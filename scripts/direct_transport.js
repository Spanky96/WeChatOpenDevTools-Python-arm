// Direct transport hooks for WeChat 4.x (WeChatAppEx ARM64).
// Read-only until post({type: 'enable', enabled: true}); dispose restores writes.
//
// Every native offset, fingerprint, guard word and the scene pointer chain
// comes from PROFILE.direct (configs/versions.json, injected by
// services/sniper.py), so a new WeChat build is a new profile, not a code edit.
(function () {
    'use strict';

    if (typeof PROFILE === 'undefined' || !PROFILE.direct) {
        throw new Error('direct PROFILE missing');
    }
    const asInt = value => typeof value === 'number' ? value
        : value == null ? undefined : parseInt(value, 16);
    const D = Object.assign({}, PROFILE.direct, {
        debug_scene: asInt(PROFILE.direct.debug_scene),
        applet_branch_word: asInt(PROFILE.direct.applet_branch_word),
        applet_branch_patch: asInt(PROFILE.direct.applet_branch_patch),
        webview_branch_word: asInt(PROFILE.direct.webview_branch_word),
        webview_branch_patch: asInt(PROFILE.direct.webview_branch_patch),
    });
    // 4.1.13: OnLoadStart calls the gate directly and the gate checks the scene.
    // 4.2.1: OnLoadStart pre-checks the scene, a debug flag and a non-empty
    // endpoint before it calls the gate, so those are staged in OnLoadStart.
    const GATE_IN_ONLOAD = D.gate_in_onload === true;
    // 4.2.2: both OnLoadStart and the gate ask one small predicate whether an
    // app may open the debug gate. While an OnLoadStart call is armed the
    // predicate answer is forced, so no scene or flag memory is written.
    const PREDICATE = !!D.predicate_func;
    const TAG_MASK = ptr('-4');   // low two bits are tags
    // The browser process re-enters OnLoadStart before its asynchronous
    // WebSocket connection is up; re-arming would replace the connecting client.
    const ARM_COOLDOWN_MS = 8000;

    const previous = globalThis.__REA_DIRECT_PROBE__;
    if (previous) previous.dispose();
    const hooks = [];
    const patches = new Map();
    // Launch scenes that may open the debug gate. An unlisted scene shows up
    // in the log as an OnLoadStart call without scene_patched: add its value
    // to the profile. 1000 is the multitab / in-WeChat web page scene (same
    // renderer pool as mini-programs, no appid). 1012 is the recognize-QR-
    // from-image entry. 1400 was observed on 2026-12-21 for a page opened
    // directly in WeChat (main frame plus sub-frame loads, type-0 renderer).
    const DEFAULT_SCENES = [
        1000, 1005, 1007, 1008, 1012, 1027, 1035, 1053, 1074, 1145, 1178,
        1256, 1260, 1302, 1308
    ];
    const allowedScenes = new Set(D.allowed_scenes || DEFAULT_SCENES);
    if (!(allowedScenes instanceof Set) || allowedScenes.has(D.debug_scene)) {
        throw new Error('invalid allowed_scenes');
    }
    let enabled = false;
    let forceLoad = false;
    // Single-instruction code patches (filter guards, event routing). Each
    // keeps its original word and is restored only while it still holds ours.
    const codePatches = [];
    let codePatched = false;
    let disposed = false;
    let connectionLeaseUntil = 0;
    let armedUntil = 0;
    let armed = null;   // {app} while an OnLoadStart call is armed

    function connectionAlive() {
        return Date.now() < connectionLeaseUntil;
    }

    function log(event, hook, details) {
        try { send(Object.assign({type: 'direct_probe', event: event, hook: hook}, details)); }
        catch (_) { }
    }

    function mapped(address, size, permission) {
        if (!address || address.isNull()) return false;
        const range = Process.findRangeByAddress(address);
        return !!range && range.protection.includes(permission)
            && address.compare(range.base) >= 0
            && address.add(size).compare(range.base.add(range.size)) <= 0;
    }

    function pointerAt(address) {
        if (!mapped(address, 8, 'r')) throw new Error('unreadable_pointer');
        const value = address.readPointer();
        if (value.isNull()) throw new Error('null_pointer');
        return value;
    }

    // The scene as this build's gate check reads it:
    //   4.1.13 / 4.2.1: U32(config + scene_offset)
    //   4.2.2: the config points at a launch-info object that owns the scene
    //          (a null pointer means WeChat's built-in default, which is never
    //          a listed scene, so nothing is armed for it)
    function sceneAddress(config) {
        const holder = D.scene_holder_offset ? pointerAt(config.add(D.scene_holder_offset)) : config;
        const scene = holder.add(D.scene_offset);
        if (!mapped(scene, 4, 'r')) throw new Error('unreadable_scene');
        return scene;
    }

    // scene pointer chain, offsets per profile:
    //   state = *(manager + gate_state_offset)
    //   app   = *(state + gate_app_offset)
    //   conf  = *(app + gate_config_offset)
    function scenePointer(manager) {
        const state = pointerAt(manager.add(D.gate_state_offset));
        const app = pointerAt(state.add(D.gate_app_offset));
        const config = pointerAt(app.add(D.gate_config_offset));
        return sceneAddress(config);
    }

    // ---- staged writes: every patch keeps the original bytes and is only
    // restored while the memory still holds what this probe wrote.
    function stage(writes, address, bytes) {
        writes.push({address: address, before: new Uint8Array(address.readByteArray(bytes.length)),
                     after: bytes});
        address.writeByteArray(bytes.buffer);
    }

    function u32(value) {
        return new Uint8Array([value & 0xff, (value >>> 8) & 0xff,
                               (value >>> 16) & 0xff, value >>> 24]);
    }

    // libc++ std::string, alternate layout: 23 inline bytes, then a flag byte
    // whose low 7 bits are the size and whose top bit marks a heap string.
    function shortString(text) {
        if (text.length > 22) throw new Error('endpoint_too_long');
        const bytes = new Uint8Array(24);
        for (let i = 0; i < text.length; i++) bytes[i] = text.charCodeAt(i);
        bytes[23] = text.length;
        return bytes;
    }

    // The std::string the gate connects to. 4.1.13 / 4.2.1 store it inline;
    // 4.2.2 stores a pointer whose low two bits are tags.
    function endpointString(owner, offset) {
        const slot = owner.add(offset);
        return D.endpoint_indirect ? pointerAt(slot).and(TAG_MASK) : slot;
    }

    function pointerBytes(value) {
        const bytes = new Uint8Array(8);
        for (let i = 0; i < 8; i++) bytes[i] = value.shr(8 * i).and(0xff).toUInt32();
        return bytes;
    }

    // A std::string owned by this script, alive for as long as the script is.
    // Builds with an indirect endpoint lend it through the pointer slot for
    // the duration of one OnLoadStart call: the gate copies it into the client
    // it creates, and no object shared by WeChat is ever written to.
    const ownedEndpoint = D.endpoint_indirect && D.debug_endpoint
        ? Memory.alloc(24) : null;
    if (ownedEndpoint) ownedEndpoint.writeByteArray(shortString(D.debug_endpoint).buffer);

    function stageEndpoint(writes, slot) {
        if (!D.endpoint_indirect) {
            stage(writes, slot, shortString(D.debug_endpoint));
            return;
        }
        const original = slot.readPointer();
        if (original.isNull()) throw new Error('null_endpoint');
        stage(writes, slot, pointerBytes(ownedEndpoint.or(original.and(3))));
    }

    // 'empty' / 'set' / 'long': the endpoint value itself is never logged.
    function endpointState(address) {
        if (!mapped(address, 24, 'r')) return 'unreadable';
        const flag = address.add(23).readU8();
        if (flag & 0x80) return 'long';
        return (flag & 0x7f) === 0 ? 'empty' : 'set';
    }

    // Restores every write that still holds this probe's bytes; memory that
    // WeChat reassigned meanwhile is left alone and reported.
    function restore(writes) {
        let ok = true;
        for (let i = writes.length - 1; i >= 0; i--) {
            const write = writes[i];
            try {
                const size = write.after.length;
                if (!mapped(write.address, size, 'w')) { ok = false; continue; }
                const now = new Uint8Array(write.address.readByteArray(size));
                let unchanged = true;
                for (let j = 0; j < size; j++) {
                    if (now[j] !== write.after[j]) { unchanged = false; break; }
                }
                if (!unchanged) { ok = false; continue; }
                write.address.writeByteArray(write.before.buffer);
            } catch (_) { ok = false; }
        }
        return ok;
    }

    function finish(patch, hook) {
        if (patches.get(patch.key) === patch) patches.delete(patch.key);
        log('scene', hook, {scene: patch.scene, restored: restore(patch.writes)});
    }

    function restoreAll() {
        armed = null;
        for (const patch of Array.from(patches.values())) finish(patch, 'gate');
        patches.clear();
    }

    // 4.2.1: OnLoadStart only calls the gate when the scene is the debug
    // scene, the debug flag is 1 and the endpoint is non-empty. Stage all of
    // them for the duration of this call.
    // 4.2.2: a predicate answers that question; it is forced while armed and
    // only the endpoint the gate connects to has to be supplied.
    function armGate(container, invocation, details) {
        if (!forceLoad || Date.now() < armedUntil) return false;
        const state = pointerAt(container.add(D.onload_state_offset));
        const manager = pointerAt(state.add(D.onload_manager_offset));
        const app = pointerAt(state.add(D.onload_app_offset || D.gate_app_offset));
        const config = pointerAt(app.add(D.gate_config_offset));
        const sceneSlot = sceneAddress(config);
        if (!PREDICATE && !scenePointer(manager).equals(sceneSlot)) {
            details.chain = 'mismatch';
            return false;
        }
        const scene = sceneSlot.readU32();
        const flagAddress = D.scene_debug_flag_offset ? config.add(D.scene_debug_flag_offset) : null;
        const managerState = pointerAt(manager.add(D.gate_state_offset));
        const stateSlot = managerState.add(D.state_endpoint_offset);
        const configSlot = config.add(D.config_endpoint_offset);
        const stateEndpoint = endpointString(managerState, D.state_endpoint_offset);
        const configEndpoint = endpointString(config, D.config_endpoint_offset);
        details.flag = flagAddress && mapped(flagAddress, 4, 'r') ? flagAddress.readU32() : null;
        details.endpoint = endpointState(stateEndpoint) + '/' + endpointState(configEndpoint);
        if (!allowedScenes.has(scene)) return false;
        // An endpoint WeChat already carries (for example from the official
        // IDE) belongs to its owner: never redirect that session.
        if (details.endpoint !== 'empty/empty') { details.skip = 'endpoint_present'; return false; }
        const key = sceneSlot.toString();
        if (patches.has(key) || patches.size >= 16) return false;
        const writes = [];
        const patch = {writes: writes, scene: scene, key: key};
        if (PREDICATE) {
            if (!mapped(stateSlot, 8, 'r') || !mapped(stateSlot, 8, 'w')) return false;
            stageEndpoint(writes, stateSlot);
        } else {
            const targets = [sceneSlot, stateSlot, configSlot];
            const sizes = [4, D.endpoint_indirect ? 8 : 24, D.endpoint_indirect ? 8 : 24];
            if (flagAddress) { targets.push(flagAddress); sizes.push(4); }
            for (let i = 0; i < targets.length; i++) {
                if (!mapped(targets[i], sizes[i], 'r') || !mapped(targets[i], sizes[i], 'w')) return false;
            }
            stage(writes, sceneSlot, u32(D.debug_scene));
            if (flagAddress) stage(writes, flagAddress, u32(1));
            stageEndpoint(writes, configSlot);
            stageEndpoint(writes, stateSlot);
        }
        patches.set(key, patch);
        invocation.patch = patch;
        armedUntil = Date.now() + ARM_COOLDOWN_MS;
        if (PREDICATE) armed = {app: app};
        details.scene_patched = scene;
        return true;
    }

    function setFilter(bypass) {
        if (bypass && !codePatched) {
            for (const patch of codePatches) {
                const current = patch.address.readU32();
                // tolerate a leftover patch from an unclean predecessor so the
                // script can re-arm after a hard kill
                if (current !== patch.expectedWord && current !== patch.patchWord) {
                    throw new Error('code_patch_changed:' + patch.name);
                }
                if (current === patch.expectedWord) {
                    Memory.patchCode(patch.address, 4, code => code.writeU32(patch.patchWord));
                }
            }
            codePatched = true;
        } else if (!bypass && codePatched) {
            for (const patch of codePatches) {
                if (patch.address.readU32() === patch.patchWord) {
                    Memory.patchCode(patch.address, 4, code => code.writeU32(patch.expectedWord));
                }
            }
            codePatched = false;
        }
    }

    function dispose() {
        if (disposed) return;
        disposed = true;
        enabled = false;
        forceLoad = false;
        connectionLeaseUntil = 0;
        setFilter(false);
        restoreAll();
        for (const hook of hooks) {
            try { hook.detach(); } catch (_) { }
        }
        hooks.length = 0;
        log('exit', 'probe', {reason: 'disposed'});
    }

    const lifetime = {dispose: dispose};
    globalThis.__REA_DIRECT_PROBE__ = lifetime;
    Script.bindWeak(lifetime, dispose);
    rpc.exports = {dispose: dispose};

    function fingerprint(module, offset, hex) {
        const address = module.base.add(offset);
        if (address.add(hex.length / 2).compare(module.base.add(module.size)) > 0
                || !mapped(address, hex.length / 2, 'r')
                || !mapped(address, hex.length / 2, 'x')) return false;
        const bytes = new Uint8Array(address.readByteArray(hex.length / 2));
        return Array.from(bytes, b => b.toString(16).padStart(2, '0')).join('') === hex;
    }

    try {
        if (Process.arch !== 'arm64' || Process.pointerSize !== 8) throw new Error('unsupported_arch');
        const module = Process.findModuleByName('WeChatAppEx Framework');
        if (!module) throw new Error('module_missing');
        const checks = [
            [D.OnLoadStartFunc, D.OnLoadStartFingerprint],
            [D.gate_func, D.gate_fingerprint],
            [D.applet_filter_func, D.applet_filter_fingerprint],
            [D.predicate_func, D.predicate_fingerprint]
        ];
        for (const [offset, hex] of checks) {
            if (offset && !fingerprint(module, offset, hex)) throw new Error('fingerprint_mismatch');
        }
        // Filter guards are patched only when the profile carries a branch
        // for them. 4.1.13: NOP/branch past the filter releases the hidden
        // payloads. 4.2.1: the filter is a whitelist whose empty result falls
        // back to the original payload, and forcing the generic path returns
        // an empty payload instead — there the filter is fingerprinted and
        // left intact.
        const guards = [
            ['applet_guard', D.applet_filter_func, D.applet_filter_fingerprint,
             D.applet_filter_branch, D.applet_branch_word, D.applet_branch_patch],
            ['webview_guard', D.webview_filter_func, D.webview_filter_fingerprint,
             D.webview_branch, D.webview_branch_word, D.webview_branch_patch]
        ];
        const register = (name, address, word, patch) => {
            address.expectedWord = word;
            address.patchWord = patch;
            codePatches.push({name: name, address: address, expectedWord: word, patchWord: patch});
        };
        for (const [name, func, funcHex, branch, word, patch] of guards) {
            if (!func || !fingerprint(module, func, funcHex)) continue;
            if (!branch) continue;
            const address = module.base.add(branch);
            if (!mapped(address, 4, 'r') || !mapped(address, 4, 'x')) throw new Error('fingerprint_mismatch');
            const current = address.readU32();
            if (name === 'applet_guard' && current !== word) throw new Error('fingerprint_mismatch');
            if (current !== word && current !== patch) continue;
            register(name, address, word, patch);
            log('scene', 'probe', {[name]: current === word ? 'guard_found' : 'already_bypassed'});
        }
        // Explicit form, one instruction per entry with its original word.
        // 4.2.1: route filter *events* to the "empty result" exit, which the
        // filter turns into the untouched payload. Left alone, the filters
        // drop events for registered frames (Network.* carry frameId) and
        // console events; responses already pass through.
        for (const entry of D.code_patches || []) {
            if (!fingerprint(module, entry.function, entry.fingerprint)) throw new Error('fingerprint_mismatch');
            const address = module.base.add(entry.site);
            if (!mapped(address, 4, 'r') || !mapped(address, 4, 'x')) throw new Error('fingerprint_mismatch');
            const current = address.readU32();
            if (current !== asInt(entry.word) && current !== asInt(entry.patch)) {
                throw new Error('code_patch_changed:' + entry.name);
            }
            register(entry.name, address, asInt(entry.word), asInt(entry.patch));
        }
        log('scene', 'probe', {code_patches: codePatches.map(patch => patch.name)});

        hooks.push(Interceptor.attach(module.base.add(D.OnLoadStartFunc), {
            onEnter: function (args) {
                const mainFrame = args[1].toInt32() !== 0;
                const details = {main_frame: mainFrame, forced: false};
                if (enabled) {
                    try {
                        const state = pointerAt(args[0].add(D.onload_state_offset));
                        const manager = pointerAt(state.add(D.onload_manager_offset));
                        const scene = scenePointer(manager).readU32();
                        details.scene = scene;
                        details.connection_reused = connectionAlive();
                        const force = forceLoad && !connectionAlive() && allowedScenes.has(scene);
                        if (force && !GATE_IN_ONLOAD) {
                            args[1] = ptr(1);
                            details.forced = true;
                        }
                        // 4.2.1 reaches the gate only with its preconditions
                        // staged; a natural main-frame call needs no argument
                        // change, a forced sub-frame call reaches the same branch.
                        if (force && GATE_IN_ONLOAD && armGate(args[0], this, details)
                                && !mainFrame) {
                            args[1] = ptr(1);
                            details.forced = true;
                        }
                    } catch (_) { details.reason = 'unavailable'; details.detail = String(_.message || _); }
                }
                log('enter', 'OnLoadStart', details);
            },
            onLeave: function () {
                if (this.patch) finish(this.patch, 'OnLoadStart');
                armed = null;
                log('exit', 'OnLoadStart');
            }
        }));
        hooks.push(Interceptor.attach(module.base.add(D.gate_func), {
            onEnter: function (args) {
                log('enter', 'gate');
                try {
                    const address = scenePointer(args[0]);
                    const scene = address.readU32();
                    const key = address.toString();
                    let flag = null;
                    if (D.scene_debug_flag_offset) {
                        const candidate = pointerAt(args[0].add(D.gate_state_offset));
                        const config = pointerAt(pointerAt(candidate.add(D.gate_app_offset)).add(D.gate_config_offset));
                        flag = config.add(D.scene_debug_flag_offset);
                    }
                    const change = enabled && !PREDICATE && !connectionAlive()
                        && allowedScenes.has(scene) && patches.size < 16 && !patches.has(key) && mapped(address, 4, 'w')
                        && (!flag || mapped(flag, 4, 'w'));
                    if (change) {
                        const writes = [];
                        stage(writes, address, u32(D.debug_scene));
                        if (flag && flag.readU32() !== 1) stage(writes, flag, u32(1));
                        const patch = {writes: writes, scene: scene, key: key};
                        patches.set(key, patch);
                        this.patch = patch;
                    }
                    log('scene', 'gate', {scene: scene, changed: change});
                } catch (_) {
                    log('scene', 'gate', {reason: 'unavailable'});
                }
            },
            onLeave: function () {
                if (this.patch) finish(this.patch, 'gate');
                log('exit', 'gate');
            }
        }));
        if (PREDICATE) {
            hooks.push(Interceptor.attach(module.base.add(D.predicate_func), {
                onEnter: function (args) {
                    this.force = false;
                    if (!armed || disposed) return;
                    this.force = true;
                    this.sameApp = args[0].equals(armed.app);
                },
                onLeave: function (retval) {
                    if (this.force) {
                        log('scene', 'predicate', {forced: retval.toInt32() === 0, same_app: this.sameApp});
                        if (retval.toInt32() === 0) retval.replace(ptr(1));
                    }
                }
            }));
        }
        log('enter', 'probe', {enabled: false, profile: PROFILE.version_id});
        recv('enable', function onEnable(message) {
            if (disposed) return;
            enabled = message.enabled === true;
            forceLoad = enabled && message.force_load === true;
            try { setFilter(enabled && message.bypass_filter === true); }
            catch (error) { log('exit', 'probe', {reason: error.message}); dispose(); return; }
            if (!enabled) restoreAll();
            log('scene', 'probe', {enabled: enabled, force_load: forceLoad, bypass_filter: codePatched});
            recv('enable', onEnable);
        });
        recv('dispose', dispose);
        recv('connection_state', function onConnectionState(message) {
            if (disposed) return;
            // The daemon renews this lease; a stopped transport cannot leave a stale guard.
            connectionLeaseUntil = message.connected === true ? Date.now() + 5000 : 0;
            recv('connection_state', onConnectionState);
        });
    } catch (error) {
        log('exit', 'probe', {reason: error.message});
        dispose();
    }
})();
