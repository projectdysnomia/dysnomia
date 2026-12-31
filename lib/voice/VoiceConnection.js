"use strict";

const util = require("node:util");
const Base = require("../structures/Base");
const ChildProcess = require("node:child_process");
const {VOICE_VERSION, VoiceOPCodes, GatewayOPCodes} = require("../Constants");
const Dgram = require("node:dgram");
const Net = require("node:net");
const Piper = require("./Piper");
const VoiceDataStream = require("./VoiceDataStream");
const {createOpus} = require("../util/Opus");

const WebSocket = typeof window !== "undefined" ? require("../util/BrowserWebSocket") : require("ws");

let EventEmitter;
try {
    EventEmitter = require("eventemitter3");
} catch {
    EventEmitter = require("node:events").EventEmitter;
}

/** @type {import("@snazzah/davey")?} */
let Davey = null;
let StableLib = null;
let Sodium = null;
let crypto = null;
let aes256Available = false;

// Sorted by preference, will choose the first available mode
const SUPPORTED_ENCRYPTION_MODES = ["aead_aes256_gcm_rtpsize", "aead_xchacha20_poly1305_rtpsize"];
const MAX_FRAME_SIZE = 1276 * 3;
const SILENCE_FRAME = Buffer.from([0xF8, 0xFF, 0xFE]);
const MAX_WS_BUFFER_ALLOC_SIZE = 5120;

// Check whether this packet has the magic marker (0xFAFA)
function isDaveFrame(packet) {
    return packet.length > 2 && packet[packet.length - 1] === 0xFA && packet[packet.length - 2] === 0xFA;
}

const converterCommand = {
    cmd: null,
    libopus: false
};

converterCommand.pickCommand = function pickCommand() {
    let tenative;
    for(const command of ["./ffmpeg", "./avconv", "ffmpeg", "avconv"]) {
        const res = ChildProcess.spawnSync(command, ["-encoders"]);
        if(!res.error) {
            if(!res.stdout.toString().includes("libopus")) {
                tenative = command;
                continue;
            }
            converterCommand.cmd = command;
            converterCommand.libopus = true;
            return;
        }
    }
    if(tenative) {
        converterCommand.cmd = tenative;
        return;
    }
};

let emittedBrowserLikeRuntimeWarning = false;

/**
 * Represents a voice connection
 * @extends EventEmitter
 */
class VoiceConnection extends EventEmitter {
    bitrate = 64_000;
    /**
     * The ID of the voice connection's current channel
     * @type {String}
     */
    channelID = null;
    channels = 2;
    /**
     * Whether the voice connection is connecting
     * @type {Boolean}
     */
    connecting = false;
    connectionTimeout = null;
    /**
     * The amount of consecutive failures encountered when decrypting.
     * @type {Number}
     */
    consecutiveDecryptionFailures = 0;
    daveEnabled = true;
    /**
     * The DAVE session if there is an active one
     * @type {import("@snazzah/davey").DAVESession?}
     */
    daveSession = null;
    frameDuration = 20;
    /**
     * The ID of the last DAVE transition that was processed
     * @type {Number?}
     */
    lastTransitionID = null;
    /**
     * Whether the voice connection is paused
     * @type {Boolean}
     */
    paused = true;
    /**
     * Whether the voice connection is ready
     * @type {Boolean}
     */
    ready = false;
    reconnecting = false;
    reinitializing = false;
    samplingRate = 48_000;
    sendBuffer = Buffer.allocUnsafe(16 + 32 + MAX_FRAME_SIZE);
    sendHeader = Buffer.alloc(12);
    sequence = 0;
    speaking = false;
    ssrcUserMap = {};
    timestamp = 0;
    udpTimeout = null;
    wsSequence = -1;
    #clientsConnected = new Set();
    #daveDowngraded = false;
    #davePendingTransitions = new Map();
    #nonce = 0;
    #nonceBuffer = null;
    #send;
    #stablelib = null;
    /** @type {String?} */
    #userID = null;
    #wsSendBuffer = null;

    // frameSize and pcmSize must come after the properties they reference to get initialized correctly
    /* eslint-disable sort-class-members/sort-class-members */
    frameSize = this.samplingRate * this.frameDuration / 1_000;
    pcmSize = this.frameSize * this.channels * 2;
    /* eslint-enable sort-class-members/sort-class-members */

    constructor(id, options = {}) {
        super();

        if(typeof window !== "undefined" && !emittedBrowserLikeRuntimeWarning) {
            process.emitWarning("Voice is not supported in browser-like runtimes. Proceed at your own caution.", "BrowserLikeRuntimeWarning", "dysnomia:VOICE_BROWSER");
            emittedBrowserLikeRuntimeWarning = true;
        }

        if(!Sodium && !StableLib) {
            try {
                Sodium = require("sodium-native");
            } catch {
                try {
                    StableLib = require("@stablelib/xchacha20poly1305");
                } catch {
                    throw new Error("Error loading libsodium/stablelib, voice not available");
                }
            }
        }

        if(!crypto) {
            try {
                crypto = require("node:crypto");
                aes256Available = crypto.getCiphers().includes("aes-256-gcm");
            } catch {
                aes256Available = false;
            }
        }

        this.daveEnabled = options.daveEncryption ?? true;
        if(!Davey && this.daveEnabled) {
            try {
                Davey = require("@snazzah/davey");
            } catch {
                // Error loading @snazzah/davey, DAVE E2EE not available
                this.daveEnabled = false;
            }
        }

        /**
         * The guild ID of the voice connection
         * @type {String}
         */
        this.id = id;
        this.shared = !!options.shared;
        this.shard = options.shard || {};
        this.opusOnly = !!options.opusOnly;
        this.wsOptions = options.ws || {};
        this.udpTimeoutAmount = options.udpTimeout || 10000;
        this.failureTolerance = options.decryptionFailureTolerance ?? 36;

        if(!this.opusOnly && !this.shared) {
            this.opus = {};
        }

        this.sendHeader[0] = 0x80;
        this.sendHeader[1] = 0x78;

        if(!options.shared) {
            if(!converterCommand.cmd) {
                converterCommand.pickCommand();
            }

            this.piper = new Piper(converterCommand.cmd, () => createOpus(this.samplingRate, this.channels, this.bitrate));
            /**
             * Fired when the voice connection encounters an error. This event should be handled by users
             * @event VoiceConnection#error
             * @prop {Error} err The error object
             */
            this.piper.on("error", (e) => this.emit("error", e));
            if(!converterCommand.libopus) {
                this.piper.libopus = false;
            }
        }

        this.#send = this.#sendUnbound.bind(this);
    }

    /**
     * The current volume level of the connection
     * @type {Number}
     */
    get volume() {
        return this.piper.volumeLevel;
    }

    connect(data) {
        this.connecting = true;
        if(this.ws && this.ws.readyState !== WebSocket.CLOSED) {
            // Internally reconnecting, but close UDP and reset ws seq
            this.disconnect(undefined, true);
            this.#closeUDP();
            this.wsSequence = -1;
            setTimeout(() => {
                if(!this.connecting && !this.ready) {
                    this.connect(data);
                }
            }, 500).unref();
            return;
        }
        clearTimeout(this.connectionTimeout);
        clearTimeout(this.udpTimeout);
        this.connectionTimeout = setTimeout(() => {
            if(this.connecting) {
                this.disconnect(new Error("Voice connection timeout"));
            }
            this.connectionTimeout = null;
        }, this.shard.client ? this.shard.client.shards.options.connectionTimeout : 30000).unref();
        if(!data.endpoint) {
            return; // Endpoint null, wait next update.
        }
        if(!data.token || !data.session_id || !data.user_id) {
            this.disconnect(new Error("Malformed voice server update: " + JSON.stringify(data)));
            return;
        }
        this.channelID = data.channel_id;
        this.#userID = data.user_id;
        const lastEndpoint = this.endpoint?.hostname;
        this.endpoint = new URL(`wss://${data.endpoint}`);
        if(this.endpoint.port === "80") {
            this.endpoint.port = "";
        }
        this.endpoint.searchParams.set("v", VOICE_VERSION);
        this.ws = new WebSocket(this.endpoint.href, this.wsOptions);
        /**
         * Fired when stuff happens and gives more info
         * @event VoiceConnection#debug
         * @prop {String} message The debug message
         */
        this.emit("debug", "Connection: " + JSON.stringify(data));
        this.ws.on("open", () => {
            /**
             * Fired when the voice connection connects
             * @event VoiceConnection#connect
             */
            this.emit("connect");
            if(this.connectionTimeout) {
                clearTimeout(this.connectionTimeout);
                this.connectionTimeout = null;
            }
            if(this.reconnecting && data.session_id === this.sessionID && data.token === this.token && lastEndpoint === this.endpoint.hostname) {
                this.emit("debug", `Resuming session (sequence ${this.wsSequence})`);
                this.sendWS(VoiceOPCodes.RESUME, {
                    server_id: this.id,
                    session_id: data.session_id,
                    token: data.token,
                    seq_ack: this.wsSequence
                });
            } else {
                this.emit("debug", "Identifying");
                this.#closeUDP(); // Closing UDP if still open during reconnect
                this.sendWS(VoiceOPCodes.IDENTIFY, {
                    max_dave_protocol_version: this.daveEnabled ? Davey?.DAVE_PROTOCOL_VERSION ?? 0 : 0,
                    server_id: this.id,
                    user_id: data.user_id,
                    session_id: data.session_id,
                    token: data.token
                });
            }
        });
        this.ws.on("message", (/** @type {Buffer} */ m, isBinary) => {
            if(isBinary) {
                if(m instanceof ArrayBuffer) {
                    m = Buffer.from(m);
                } else if(Array.isArray(m)) { // Fragmented messages
                    m = Buffer.concat(m); // Copyfull concat is slow, but no alternative
                }
                const seq = m.readUInt16BE(0);
                this.wsSequence = seq;

                const op = m.readUInt8(2);
                switch(op) {
                    case VoiceOPCodes.MLS_EXTERNAL_SENDER: {
                        this.daveSession.setExternalSender(m.subarray(3));
                        this.emit("debug", "Set MLS external sender");
                        break;
                    }
                    case VoiceOPCodes.MLS_PROPOSALS: {
                        /** @type {import("@snazzah/davey").ProposalsOperationType} */
                        const optype = m.readUInt8(3);
                        try {
                            const {commit, welcome} = this.daveSession.processProposals(optype, m.subarray(4), [...this.#clientsConnected, this.#userID]);
                            if(commit) {
                                this.sendWSBinary(VoiceOPCodes.MLS_COMMIT_WELCOME, welcome ? Buffer.concat([commit, welcome]) : commit);
                            }
                            this.emit("debug", "MLS proposals processed");
                        } catch(e) {
                            this.emit("warn", `MLS proposals errored: ${e}`);
                            if(this.lastTransitionID !== null) {
                                if(!this.reinitializing) {
                                    this.recoverFromInvalidTransition(this.lastTransitionID);
                                }
                            } else {
                                // I have no idea how to recover from this properly, panic and die until I have a clearer solution from staff
                                this.disconnect(new Error("Failed to process MLS proposals"));
                            }
                        }
                        break;
                    }
                    case VoiceOPCodes.MLS_ANNOUNCE_COMMIT_TRANSITION: {
                        const transitionID = m.readUInt16BE(3);
                        try {
                            if(!this.daveSession.processCommit(m.subarray(5), [...this.#clientsConnected, this.#userID])) {
                                this.emit("debug", `MLS commit ignored (transition ID: ${transitionID})`);
                                break;
                            }
                            this.daveSession.prepareTransition(transitionID, this.daveSession.protocolVersion);
                            if(transitionID !== 0) {
                                this.#davePendingTransitions.set(transitionID, this.daveProtocolVersion);
                                this.sendWS(VoiceOPCodes.DAVE_TRANSITION_READY, {transition_id: transitionID});
                            } else {
                                this.lastTransitionID = transitionID;
                                this.reinitializing = false;
                            }
                            this.emit("debug", `MLS commit processed (transition ID: ${transitionID})`);
                        } catch(e) {
                            this.emit("warn", `MLS commit errored: ${e}`);
                            this.recoverFromInvalidTransition(transitionID);
                        }
                        break;
                    }
                    case VoiceOPCodes.MLS_WELCOME: {
                        const transitionID = m.readUInt16BE(3);
                        try {
                            // Welcome rosters include ourselves
                            this.daveSession.processWelcome(m.subarray(5), [...this.#clientsConnected, this.#userID]);
                            this.daveSession.prepareTransition(transitionID, this.daveSession.protocolVersion);
                            if(transitionID !== 0) {
                                this.#davePendingTransitions.set(transitionID, this.daveProtocolVersion);
                                this.sendWS(VoiceOPCodes.DAVE_TRANSITION_READY, {transition_id: transitionID});
                            } else {
                                this.lastTransitionID = transitionID;
                                this.reinitializing = false;
                            }
                            this.emit("debug", `MLS welcome processed (transition ID: ${transitionID})`);
                        } catch(e) {
                            this.emit("warn", `MLS welcome errored: ${e}`);
                            this.recoverFromInvalidTransition(transitionID);
                        }
                        break;
                    }
                }
                return;
            }
            const packet = JSON.parse(m);
            if(this.listeners("debug").length > 0) {
                this.emit("debug", "Rec: " + JSON.stringify(packet));
            }
            if(packet.seq) {
                this.wsSequence = packet.seq;
            }
            switch(packet.op) {
                case VoiceOPCodes.READY: {
                    this.ssrc = packet.d.ssrc;
                    this.sendHeader.writeUInt32BE(this.ssrc, 8);

                    const availableMode = SUPPORTED_ENCRYPTION_MODES.find((mode) => packet.d.modes.includes(mode) && (mode === "aead_aes256_gcm_rtpsize" ? aes256Available : true));
                    if(!availableMode) {
                        throw new Error("No supported voice mode found");
                    }

                    this.modes = packet.d.modes;

                    this.udpIP = packet.d.ip;
                    this.udpPort = packet.d.port;

                    this.sessionID = data.session_id;
                    this.token = data.token;

                    this.emit("debug", "Connecting to UDP: " + this.udpIP + ":" + this.udpPort);

                    this.udpSocket = Dgram.createSocket(Net.isIPv6(this.udpIP) ? "udp6" : "udp4");
                    this.udpSocket.on("error", (err, msg) => {
                        this.emit("error", err);
                        if(msg) {
                            this.emit("debug", "Voice UDP error: " + msg);
                        }
                        if(this.ready || this.connecting) {
                            this.disconnect(err);
                        }
                    });
                    this.udpSocket.once("message", (packet) => {
                        if(this.udpTimeout) {
                            clearTimeout(this.udpTimeout);
                            this.udpTimeout = null;
                        }
                        let i = 8;
                        while(packet[i] !== 0) {
                            i++;
                        }
                        const localIP = packet.toString("ascii", 8, i);
                        const localPort = packet.readUInt16BE(packet.length - 2);
                        this.emit("debug", `Discovered IP: ${localIP}:${localPort} (${packet.toString("hex")})`);

                        this.sendWS(VoiceOPCodes.SELECT_PROTOCOL, {
                            protocol: "udp",
                            data: {
                                address: localIP,
                                port: localPort,
                                mode: availableMode
                            }
                        });
                    });
                    this.udpSocket.on("close", (err) => {
                        if(err) {
                            this.emit("warn", "Voice UDP close: " + err);
                        }
                        if(this.ready || this.connecting) {
                            this.disconnect(err);
                        }
                    });
                    this.udpTimeout = setTimeout(() => {
                        if(!this.ready) {
                            this.disconnect(new Error("IP discovery timeout"));
                        }
                        this.udpTimeout = null;
                    }, this.udpTimeoutAmount).unref();
                    const udpMessage = Buffer.alloc(74);
                    udpMessage.writeUInt16BE(0x1, 0);
                    udpMessage.writeUInt16BE(70, 2);
                    udpMessage.writeUInt32BE(this.ssrc, 4);
                    this.sendUDPPacket(udpMessage);
                    break;
                }
                case VoiceOPCodes.RESUMED: {
                    this.connecting = false;
                    this.reconnecting = false;
                    this.ready = true;
                    /**
                     * Fired when the voice connection was resumed
                     * @event VoiceConnection#resumed
                     */
                    this.emit("resumed");
                    break;
                }
                case VoiceOPCodes.SESSION_DESCRIPTION: {
                    this.mode = packet.d.mode;
                    this.secret = Buffer.from(packet.d.secret_key);
                    this.#nonceBuffer = Buffer.alloc(this.mode === "aead_aes256_gcm_rtpsize" ? 12 : 24);
                    if(this.mode === "aead_xchacha20_poly1305_rtpsize" && StableLib) {
                        this.#stablelib = new StableLib.XChaCha20Poly1305(this.secret);
                    }
                    this.daveProtocolVersion = packet.d.dave_protocol_version;
                    this.#daveDowngraded = this.daveProtocolVersion === 0;
                    this.connecting = false;
                    this.reconnecting = false;
                    this.ready = true;
                    this.#reinitDaveSession(data.user_id, data.channel_id);

                    // Send audio to properly establish the socket (e.g. for voice receive)
                    this.sendAudioFrame(SILENCE_FRAME, this.frameSize);
                    /**
                     * Fired when the voice connection turns ready
                     * @event VoiceConnection#ready
                     */
                    this.emit("ready");
                    this.resume();
                    if(this.receiveStreamOpus || this.receiveStreamPCM) {
                        this.registerReceiveEventHandler();
                    }
                    break;
                }
                case VoiceOPCodes.HEARTBEAT_ACK: {
                    /**
                     * Fired when the voice connection receives a pong
                     * @event VoiceConnection#pong
                     * @prop {Number} latency The current latency in milliseconds
                     */
                    this.emit("pong", Date.now() - packet.d.t);
                    break;
                }
                case VoiceOPCodes.SPEAKING: {
                    this.ssrcUserMap[packet.d.ssrc] = packet.d.user_id;
                    /**
                     * Fired when a user begins speaking
                     * @event VoiceConnection#speakingStart
                     * @prop {String} userID The ID of the user that began speaking
                     */
                    /**
                     * Fired when a user stops speaking
                     * @event VoiceConnection#speakingStop
                     * @prop {String} userID The ID of the user that stopped speaking
                     */
                    this.emit(packet.d.speaking ? "speakingStart" : "speakingStop", packet.d.user_id);
                    break;
                }
                case VoiceOPCodes.HELLO: {
                    if(this.heartbeatInterval) {
                        clearInterval(this.heartbeatInterval);
                    }
                    this.heartbeatInterval = setInterval(() => {
                        this.heartbeat();
                    }, packet.d.heartbeat_interval);

                    this.heartbeat();
                    break;
                }
                case VoiceOPCodes.CLIENTS_CONNECT: {
                    packet.d.user_ids.forEach((id) => this.#clientsConnected.add(id));
                    /**
                     * Fired when one or more clients connect to the voice channel
                     * @event VoiceConnection#usersConnect
                     * @prop {String[]} userIDs The IDs of the users that connected
                     */
                    this.emit("usersConnect", packet.d.user_ids);
                    break;
                }
                case VoiceOPCodes.CLIENT_DISCONNECT: {
                    if(this.opus) {
                        // opusscript requires manual cleanup
                        this.opus[packet.d.user_id]?.delete?.();

                        delete this.opus[packet.d.user_id];
                    }

                    this.#clientsConnected.delete(packet.d.user_id);

                    // remove their SSRC
                    for(const [ssrc, userID] of Object.entries(this.ssrcUserMap)) {
                        if(packet.d.user_id === userID) {
                            delete this.ssrcUserMap[Number(ssrc)];
                            break;
                        }
                    }

                    /**
                     * Fired when a user disconnects from the voice server
                     * @event VoiceConnection#userDisconnect
                     * @prop {String} userID The ID of the user that disconnected
                     */
                    this.emit("userDisconnect", packet.d.user_id);
                    break;
                }
                case VoiceOPCodes.DAVE_PREPARE_TRANSITION: {
                    this.emit("debug", `Preparing for DAVE transition (${packet.d.transition_id}, v${packet.d.protocol_version})`);
                    this.#davePendingTransitions.set(packet.d.transition_id, packet.d.protocol_version);
                    this.daveSession?.prepareTransition(packet.d.transition_id, packet.d.protocol_version);

                    // Upon receiving this message, clients enable passthrough mode on their receive-side
                    // https://daveprotocol.com/#downgrade-to-transport-only-encryption
                    if(packet.d.protocol_version === 0) {
                        this.daveSession?.setPassthroughMode(true);
                    }

                    // When the included transition ID is 0, the transition is for (re)initialization and it can be executed immediately.
                    if(packet.d.transition_id === 0) {
                        this.#executePendingTransition(packet.d.transition_id);
                    } else {
                        this.sendWS(VoiceOPCodes.DAVE_TRANSITION_READY, {transition_id: packet.d.transition_id});
                    }
                    break;
                }
                case VoiceOPCodes.DAVE_EXECUTE_TRANSITION: {
                    this.emit("debug", `Executing DAVE transition (${packet.d.transition_id})`);
                    const transitioned = this.#executePendingTransition(packet.d.transition_id);
                    if(transitioned) {
                        /**
                         * Fired when the DAVE session transitions to a new epoch
                         * @event VoiceConnection#transitioned
                         * @prop {Number} transitionID The ID of the transition
                         */
                        this.emit("transitioned", packet.d.transition_id);
                    }
                    break;
                }
                case VoiceOPCodes.DAVE_PREPARE_EPOCH: {
                    this.emit("debug", `Preparing for DAVE epoch (${packet.d.epoch})`);
                    // When the epoch ID is equal to 1, this message indicates that a new MLS group is to be created for the given protocol version.
                    if(packet.d.epoch === 1) {
                        this.daveProtocolVersion = packet.d.protocol_version;
                        this.#reinitDaveSession(data.user_id, data.channel_id);
                    }
                    break;
                }
                default: {
                    this.emit("unknown", packet);
                    break;
                }
            }
        });
        this.ws.on("error", (err) => {
            this.emit("error", err);
        });
        this.ws.on("close", (code, reason) => {
            let err = !code || code === 1000 ? null : new Error(code + ": " + reason);
            this.emit("warn", `Voice WS close ${code}: ${reason}`);
            if(this.connecting || this.ready) {
                let reconnecting = true;
                if(code === 1000 || code === 4006 || code === 4021 || code === 4017) {
                    reconnecting = false;
                } else if(code === 4014 || code === 4022) {
                    if(this.channelID) {
                        data.endpoint = null;
                        reconnecting = true;
                        err = null;
                    } else {
                        reconnecting = false;
                    }
                }

                this.disconnect(err, reconnecting);

                if(reconnecting) {
                    // Reset resume params if we cant resume
                    const canResume = code === 4015 || code < 4000;
                    if(!canResume) {
                        this.wsSequence = -1;
                        this.sessionID = null;
                        this.token = null;
                        this.#closeUDP();
                    }
                    setTimeout(() => {
                        if(!this.connecting && !this.ready) {
                            this.connect(data);
                        }
                    }, 500).unref();
                }
            }
        });
    }

    disconnect(error, reconnecting) {
        this.connecting = false;
        this.reconnecting = reconnecting;
        this.ready = false;

        if(this.connectionTimeout) {
            clearTimeout(this.connectionTimeout);
            this.connectionTimeout = null;
        }

        try {
            if(!reconnecting) {
                this.speaking = false;
                this.timestamp = 0;
                this.sequence = 0;
                this.stopPlaying();
            }
        } catch(err) {
            this.emit("error", err);
        }
        if(this.heartbeatInterval) {
            clearInterval(this.heartbeatInterval);
            this.heartbeatInterval = null;
        }
        if(!reconnecting) {
            this.#closeUDP();
        }
        if(this.ws) {
            try {
                if(reconnecting) {
                    if(this.ws.readyState === WebSocket.OPEN) {
                        this.ws.close(4901, "Dysnomia: reconnect");
                    } else {
                        this.emit("debug", `Terminating websocket (state: ${this.ws.readyState})`);
                        this.ws.terminate();
                    }
                } else {
                    this.ws.close(1000, "Dysnomia: normal");
                }
            } catch(err) {
                this.emit("error", err);
            }
            this.ws = null;
        }
        if(reconnecting) {
            if(error) {
                this.emit("error", error);
            }
        } else {
            this.channelID = null;
            this.sessionID = null;
            this.token = null;
            this.wsSequence = -1;
            this.#stablelib = null;
            this.updateVoiceState();
            /**
             * Fired when the voice connection disconnects
             * @event VoiceConnection#disconnect
             * @prop {Error?} error The error, if any
             */
            this.emit("disconnect", error);
        }
    }

    /**
     * Get the verification code between the bot and a user in the session.
     * @param {String} userID The ID of the user to get the verification code of
     */
    async getVerificationCode(userID) {
        if(!this.daveSession) {
            throw new Error("Session not available");
        }

        return this.daveSession.getVerificationCode(userID);
    }

    heartbeat() {
        this.sendWS(VoiceOPCodes.HEARTBEAT, {
            t: Date.now(),
            seq_ack: this.wsSequence
        });
        if(this.udpSocket) {
            // NAT/connection table keep-alive
            const udpMessage = Buffer.from([0x80, 0xC8, 0x0, 0x0]);
            this.sendUDPPacket(udpMessage);
        }
    }

    /**
     * Pause sending audio (if playing)
     */
    pause() {
        this.paused = true;
        this.setSpeaking(0);
        if(this.current) {
            if(!this.current.pausedTimestamp) {
                this.current.pausedTimestamp = Date.now();
            }
            if(this.current.timeout) {
                clearTimeout(this.current.timeout);
                this.current.timeout = null;
            }
        }
    }

    /**
     * Play an audio or video resource. If playing from a non-opus resource, FFMPEG should be compiled with --enable-libopus for best performance. If playing from HTTPS, FFMPEG must be compiled with --enable-openssl
     * @param {ReadableStream | String} resource The audio or video resource, either a ReadableStream, URL, or file path
     * @param {Object} [options] Music options
     * @param {Array<String>} [options.encoderArgs] Additional encoder parameters to pass to ffmpeg/avconv (after -i)
     * @param {String} [options.format] The format of the resource. If null, FFmpeg will attempt to guess and play the format. Available options: "dca", "ogg", "webm", "pcm", "opusPackets", null
     * @param {Number} [options.frameDuration=20] The resource opus frame duration (required for DCA/Ogg)
     * @param {Number} [options.frameSize=2880] The resource opus frame size
     * @param {Boolean} [options.inlineVolume=false] Whether to enable on-the-fly volume changing. Note that enabling this leads to increased CPU usage
     * @param {Array<String>} [options.inputArgs] Additional input parameters to pass to ffmpeg/avconv (before -i)
     * @param {Number} [options.pcmSize=options.frameSize*2*this.channels] The PCM size if the "pcm" format is used
     * @param {Number} [options.samplingRate=48000] The resource audio sampling rate
     * @param {Number} [options.voiceDataTimeout=2000] Timeout when waiting for voice data (-1 for no timeout)
     */
    play(source, options = {}) {
        if(this.shared) {
            throw new Error("Cannot play stream on shared voice connection");
        }
        if(!this.ready) {
            throw new Error("Not ready yet");
        }

        options.format = options.format || null;
        options.voiceDataTimeout = !isNaN(options.voiceDataTimeout) ? options.voiceDataTimeout : 2000;
        options.inlineVolume = !!options.inlineVolume;
        options.inputArgs = options.inputArgs || [];
        options.encoderArgs = options.encoderArgs || [];

        options.samplingRate = options.samplingRate || this.samplingRate;
        options.frameDuration = options.frameDuration || this.frameDuration;
        options.frameSize = options.frameSize || options.samplingRate * options.frameDuration / 1000;
        options.pcmSize = options.pcmSize || options.frameSize * 2 * this.channels;

        if(!this.piper.encode(source, options)) {
            this.emit("error", new Error("Unable to encode source"));
            return;
        }

        this.ended = false;
        /**
         * The state of the currently playing stream
         * @type {VoiceConnection.CurrentState}
         */
        this.current = {
            startTime: 0, // later
            playTime: 0,
            pausedTimestamp: 0,
            pausedTime: 0,
            bufferingTicks: 0,
            options: options,
            timeout: null,
            buffer: null
        };

        /**
         * Whether the voice connection is playing something
         * @type {Boolean}
         */
        this.playing = true;

        /**
         * Fired when the voice connection starts playing a stream
         * @event VoiceConnection#start
         */
        this.emit("start");

        this.#send();
    }

    /**
     * Generate a receive stream for the voice connection.
     * @param {String} [type="pcm"] The desired voice data type, either "opus" or "pcm"
     * @returns {VoiceDataStream}
     */
    receive(type) {
        if(type === "pcm") {
            if(!this.receiveStreamPCM) {
                this.receiveStreamPCM = new VoiceDataStream(type);
                if(!this.receiveStreamOpus) {
                    this.registerReceiveEventHandler();
                }
            }
        } else if(type === "opus") {
            if(!this.receiveStreamOpus) {
                this.receiveStreamOpus = new VoiceDataStream(type);
                if(!this.receiveStreamPCM) {
                    this.registerReceiveEventHandler();
                }
            }
        } else {
            throw new Error(`Unsupported voice data type: ${type}`);
        }
        return type === "pcm" ? this.receiveStreamPCM : this.receiveStreamOpus;
    }

    recoverFromInvalidTransition(transitionID) {
        this.emit("warn", `Invalidating transition ${transitionID}`);
        this.reinitializing = true;
        this.consecutiveDecryptionFailures = 0;
        this.sendWS(VoiceOPCodes.MLS_INVALID_COMMIT_WELCOME, {transition_id: transitionID});
        this.#reinitDaveSession(this.#userID, this.channelID);
    }

    /**
     * The voice privacy code of the current DAVE session.
     * @type {String?}
     */
    get voicePrivacyCode() {
        return this.daveSession?.voicePrivacyCode ?? undefined;
    }

    registerReceiveEventHandler() {
        this.udpSocket.on("message", (msg) => {
            if(msg[1] !== 0x78) { // unknown payload type, ignore
                return;
            }
            const rtpVersion = msg[0] >> 6;
            if(rtpVersion !== 2) { // Check if RTP version is 2
                this.emit("warn", "Recieved packet with an invalid RTP version: " + rtpVersion);
                return;
            }

            // RFC3550 5.1: RTP Fixed Header Fields
            const hasExtension = !!(msg[0] & 0b10000);
            const hasPadding = !!(msg[0] & 0b100000);
            const cc = msg[0] & 0b1111;
            const nonce = Buffer.alloc(this.mode === "aead_aes256_gcm_rtpsize" ? 12 : 24);
            msg.copy(nonce, 0, msg.length - 4, msg.length);

            // Header Size = Fixed Header Length + (CSRC Identifier Length * CSRC count) + Extension
            let headerSize = 12 + (cc * 4);
            if(hasExtension) {
                headerSize += 4;
            }

            let data;
            if(this.mode === "aead_aes256_gcm_rtpsize") {
                const decipher = crypto.createDecipheriv("aes-256-gcm", this.secret, nonce);
                decipher.setAAD(msg.subarray(0, headerSize));
                decipher.setAuthTag(msg.subarray(msg.length - 20, msg.length - 4));
                data = Buffer.concat([decipher.update(msg.subarray(headerSize, msg.length - 20)), decipher.final()]);
            } else if(Sodium) {
                data = Buffer.alloc(msg.length - (headerSize + 4) - Sodium.crypto_aead_xchacha20poly1305_ietf_ABYTES);
                Sodium.crypto_aead_xchacha20poly1305_ietf_decrypt(
                    data,
                    null,
                    msg.subarray(headerSize, msg.length - 4),
                    msg.subarray(0, headerSize),
                    nonce,
                    this.secret
                );
            } else if(this.#stablelib) {
                data = this.#stablelib.open(
                    nonce,
                    msg.subarray(headerSize, msg.length - 4),
                    msg.subarray(0, headerSize)
                );
                if(!data) {
                    return this.emit("warn", "Failed to unseal received packet");
                }
                // Stablelib returns a UInt8Array, but we should keep it a buffer to be consistent
                data = Buffer.from(data.buffer);
            }

            // RFC3550 5.1: Padding (may need testing)
            if(hasPadding) {
                const paddingAmount = data[data.length - 1];
                if(paddingAmount < data.length) {
                    data = data.subarray(0, data.length - paddingAmount);
                }
            }

            // Not a RFC5285 One Byte Header Extension (not negotiated)
            if(hasExtension) {
                const extOffset = headerSize - 4;
                if(msg[extOffset + 0] === 0xbe && msg[extOffset + 1] === 0xde) { // RFC3550 5.3.1: RTP Header Extension
                    // For rtpsize modes, the length bit is outside of the decrypted data.
                    const l = msg[extOffset + 2] << 8 | msg[extOffset + 3];
                    data = data.subarray(l * 4);
                }
            }

            // Drop the packet if it's empty, this is usually because of the packet being completely padding
            if(data.length === 0) {
                return this.emit("warn", "Packet was dropped due to it being an empty packet");
            }

            const userID = this.ssrcUserMap[msg.readUIntBE(8, 4)];
            let dropPacket = false;
            if(this.daveSession && !data.equals(SILENCE_FRAME)) {
                if(this.daveSession.ready && !userID) {
                    this.emit("warn", "Packet was dropped due having an undefined user ID during a DAVE session");
                    dropPacket = true;
                } else if(!this.daveSession.ready && this.daveProtocolVersion !== 0 && !this.#daveDowngraded) {
                    this.emit("warn", "Packet was dropped due to DAVE session not being ready yet");
                    dropPacket = true;
                } else if(userID) {
                    const canDecrypt = this.daveSession.ready && (this.#daveReady || this.daveSession.canPassthrough(userID));
                    try {
                        if(canDecrypt) {
                            data = this.daveSession.decrypt(userID, Davey.MediaType.AUDIO, data);
                            this.consecutiveDecryptionFailures = 0;
                        } else if(isDaveFrame(data)) {
                            this.emit("debug", `Packet was dropped due to it being encrypted while ${userID} cannot be decrypted`);
                            dropPacket = true;
                        }
                    } catch {
                        if(!this.#daveReady) {
                            this.emit("debug", `Failed to decrypt received E2EE packet from ${userID} (session downgraded)`);
                        } else if(!this.reinitializing && this.#davePendingTransitions.size === 0) {
                            this.consecutiveDecryptionFailures++;
                            this.emit("warn", `Failed to decrypt received E2EE packet from ${userID} (${this.consecutiveDecryptionFailures} consecutive fails)`);
                            if(this.failureTolerance > 0 && this.lastTransitionID !== null && this.consecutiveDecryptionFailures > this.failureTolerance) {
                                this.recoverFromInvalidTransition(this.lastTransitionID);
                            }
                        } else if(this.reinitializing) {
                            this.emit("warn", `Failed to decrypt received E2EE packet from ${userID} (reinitializing session)`);
                        } else if(this.#davePendingTransitions.size > 0) {
                            this.emit(
                                "warn",
                                `Failed to decrypt received E2EE packet from ${userID} (${this.#davePendingTransitions.size} pending transition[s])`
                            );
                        }
                        return;
                    }
                }
            }

            if(dropPacket) {
                return;
            }

            if(this.receiveStreamOpus) {
                /**
                 * Fired when a voice data packet is received
                 * @event VoiceDataStream#data
                 * @prop {Buffer} data The voice data
                 * @prop {String} userID The user who sent the voice packet
                 * @prop {Number} timestamp The intended timestamp of the packet
                 * @prop {Number} sequence The intended sequence number of the packet
                 */
                this.receiveStreamOpus.emit("data", data, userID, msg.readUIntBE(4, 4), msg.readUIntBE(2, 2));
            }
            if(this.receiveStreamPCM) {
                this.opus[userID] ??= createOpus(this.samplingRate, this.channels, this.bitrate);

                data = this.opus[userID].decode(data, this.frameSize);
                if(!data) {
                    return this.emit("warn", "Failed to decode received packet");
                }
                this.receiveStreamPCM.emit("data", data, userID, msg.readUIntBE(4, 4), msg.readUIntBE(2, 2));
            }
        });
    }

    /**
     * Resume sending audio (if paused)
     */
    resume() {
        this.paused = false;
        if(this.current) {
            this.setSpeaking(1);
            if(this.current.pausedTimestamp) {
                this.current.pausedTime += Date.now() - this.current.pausedTimestamp;
                this.current.pausedTimestamp = 0;
            }
            this.#send();
        } else {
            this.setSpeaking(0);
        }
    }

    /**
     * Send a packet containing an Opus audio frame
     * @param {Buffer} frame The Opus audio frame
     * @param {Number} [frameSize] The size (in samples) of the Opus audio frame
     */
    sendAudioFrame(frame, frameSize = this.frameSize) {
        this.timestamp = (this.timestamp + frameSize) >>> 0;
        this.sequence = (this.sequence + 1) & 0xFFFF;

        return this._sendAudioFrame(frame);
    }

    /**
     * Send a packet through the connection's UDP socket. The packet is dropped if the socket isn't established
     * @param {Buffer} packet The packet data
     */
    sendUDPPacket(packet) {
        if(this.udpSocket) {
            try {
                this.udpSocket.send(packet, 0, packet.length, this.udpPort, this.udpIP);
            } catch(e) {
                this.emit("error", e);
            }
        }
    }

    sendWS(op, data) {
        if(this.ws?.readyState === WebSocket.OPEN) {
            data = JSON.stringify({op: op, d: data});
            this.ws.send(data);
            this.emit("debug", data);
        }
    }

    sendWSBinary(op, data) {
        if(this.ws?.readyState === WebSocket.OPEN) {
            const buffer = data.length > MAX_WS_BUFFER_ALLOC_SIZE - 1 ? Buffer.allocUnsafe(1 + data.length) : (this.#wsSendBuffer ??= Buffer.allocUnsafe(MAX_WS_BUFFER_ALLOC_SIZE));
            data.copy(buffer, 1);
            buffer.writeUInt8(op);
            this.ws.send(buffer.subarray(0, 1 + data.length));
        }
    }

    setSpeaking(value, delay = 0) {
        this.speaking = value === true ? 1 : value === false ? 0 : value;
        this.sendWS(VoiceOPCodes.SPEAKING, {
            speaking: value,
            delay: delay,
            ssrc: this.ssrc
        });
    }

    /**
     * Modify the output volume of the current stream (if inlineVolume is enabled for the current stream)
     * @param {Number} [volume=1.0] The desired volume. 0.0 is 0%, 1.0 is 100%, 2.0 is 200%, etc. It is not recommended to go above 2.0
     */
    setVolume(volume) {
        this.piper.setVolume(volume);
    }

    /**
     * Stop the bot from sending audio
     */
    stopPlaying() {
        if(this.ended) {
            return;
        }
        this.ended = true;
        if(this.current?.timeout) {
            clearTimeout(this.current.timeout);
            this.current.timeout = null;
        }
        this.current = null;
        if(this.piper) {
            this.piper.stop();
            this.piper.resetPackets();
        }

        if(this.secret) {
            for(let i = 0; i < 5; i++) {
                this.sendAudioFrame(SILENCE_FRAME, this.frameSize);
            }
        }
        this.playing = false;
        this.setSpeaking(0);

        /**
         * Fired when the voice connection finishes playing a stream
         * @event VoiceConnection#end
         */
        this.emit("end");
    }

    /**
     * Switch the voice channel the bot is in. The channel to switch to must be in the same guild as the current voice channel
     * @param {String} channelID The ID of the voice channel
     */
    switchChannel(channelID, reactive) {
        if(this.channelID === channelID) {
            return;
        }

        this.channelID = channelID;
        if(reactive) {
            if(this.reconnecting && !channelID) {
                this.disconnect();
            }
        } else {
            this.updateVoiceState();
        }
    }

    /**
     * Update the bot's voice state
     * @param {Boolean} selfMute Whether the bot muted itself or not (audio receiving is unaffected)
     * @param {Boolean} selfDeaf Whether the bot deafened itself or not (audio sending is unaffected)
     */
    updateVoiceState(selfMute, selfDeaf) {
        this.shard.sendWS?.(GatewayOPCodes.VOICE_STATE_UPDATE, {
            guild_id: this.id,
            channel_id: this.channelID || null,
            self_mute: !!selfMute,
            self_deaf: !!selfDeaf
        });
    }

    _destroy() {
        if(this.opus) {
            for(const key in this.opus) {
                this.opus[key].delete?.();
                delete this.opus[key];
            }
        }
        delete this.piper;
        if(this.receiveStreamOpus) {
            this.receiveStreamOpus.removeAllListeners();
            this.receiveStreamOpus = null;
        }
        if(this.receiveStreamPCM) {
            this.receiveStreamPCM.removeAllListeners();
            this.receiveStreamPCM = null;
        }
    }

    _sendAudioFrame(unencryptedFrame) {
        const headerSize = this.sendHeader.length;
        this.sendHeader.writeUInt16BE(this.sequence, 2);
        this.sendHeader.writeUInt32BE(this.timestamp, 4);

        this.#nonce = (this.#nonce + 1) >>> 0;
        this.#nonceBuffer.writeUInt32BE(this.#nonce, 0);

        let frame = unencryptedFrame;
        if(this.#daveReady && !unencryptedFrame.equals(SILENCE_FRAME)) {
            // After a welcome, we dont yet have a key until the transition is executed,
            // so sadly we need to drop outbound frames until then to avoid leakage
            if(!this.daveSession.canEncrypt) {
                return;
            }
            frame = this.daveSession.encryptOpus(unencryptedFrame);
        }

        if(this.mode === "aead_aes256_gcm_rtpsize") {
            const cipher = crypto.createCipheriv("aes-256-gcm", this.secret, this.#nonceBuffer);
            cipher.setAAD(this.sendHeader);
            const result = Buffer.concat([cipher.update(frame), cipher.final(), cipher.getAuthTag()]);
            this.sendHeader.copy(this.sendBuffer, 0, 0, headerSize);
            result.copy(this.sendBuffer, headerSize);
            this.#nonceBuffer.copy(this.sendBuffer, headerSize + result.length, 0, 4); // nonce padding
            return this.sendUDPPacket(this.sendBuffer.subarray(0, headerSize + result.length + 4));
        } else if(Sodium) {
            const ABYTES = Sodium.crypto_aead_xchacha20poly1305_ietf_ABYTES;
            const length = frame.length + ABYTES;
            this.sendBuffer.fill(0, headerSize + frame.length, headerSize + frame.length + ABYTES);
            frame.copy(this.sendBuffer, headerSize);
            Sodium.crypto_aead_xchacha20poly1305_ietf_encrypt(
                this.sendBuffer.subarray(headerSize, headerSize + length),
                this.sendBuffer.subarray(headerSize, headerSize + frame.length),
                this.sendHeader,
                null,
                this.#nonceBuffer,
                this.secret
            );
            this.sendHeader.copy(this.sendBuffer, 0, 0, headerSize);
            this.#nonceBuffer.copy(this.sendBuffer, headerSize + length, 0, 4); // nonce padding
            return this.sendUDPPacket(this.sendBuffer.subarray(0, headerSize + length + 4));
        } else if(this.#stablelib) {
            const length = frame.length + StableLib.TAG_LENGTH;
            this.sendBuffer.fill(0, headerSize + frame.length, headerSize + length);
            this.#stablelib.seal(
                this.#nonceBuffer,
                frame,
                this.sendHeader,
                this.sendBuffer.subarray(headerSize, headerSize + length)
            );
            this.sendHeader.copy(this.sendBuffer, 0, 0, headerSize);
            this.#nonceBuffer.copy(this.sendBuffer, headerSize + length, 0, 4); // nonce padding
            return this.sendUDPPacket(this.sendBuffer.subarray(0, headerSize + length + 4));
        }
    }

    #closeUDP() {
        if(this.udpSocket) {
            try {
                this.udpSocket.close();
            } catch(err) {
                if(err.message !== "Not running") {
                    this.emit("error", err);
                }
            }
            this.udpSocket = null;
        }
    }

    get #daveReady() {
        return this.daveProtocolVersion !== 0 && !this.#daveDowngraded && this.daveSession?.ready;
    }

    #executePendingTransition(transitionID) {
        if(!this.#davePendingTransitions.has(transitionID)) {
            this.emit("warn", `Received execute transition, but we don't have a pending transition for ${transitionID}`);
            return false;
        }

        // ID 0 already gets executed by davey
        if(transitionID !== 0) {
            try {
                if(!this.daveSession?.executeTransition(transitionID)) {
                    this.#davePendingTransitions.delete(transitionID);
                    this.emit("warn", `Failed to execute DAVE transition ${transitionID}: davey did not execute it`);
                    return false;
                }
            } catch(e) {
                this.#davePendingTransitions.delete(transitionID);
                this.emit("warn", `Failed to execute DAVE transition ${transitionID}: ${e}`);
                return false;
            }
        }

        const oldVersion = this.daveProtocolVersion;
        this.daveProtocolVersion = this.#davePendingTransitions.get(transitionID);

        // Handle upgrades & defer downgrades
        if(oldVersion !== this.daveProtocolVersion && this.daveProtocolVersion === 0) {
            this.#daveDowngraded = true;
            this.emit("debug", "DAVE protocol downgraded");
        } else if(transitionID > 0 && this.#daveDowngraded) {
            this.#daveDowngraded = false;
            this.daveSession?.setPassthroughMode(false, 10);
            this.emit("debug", "DAVE protocol upgraded");
        }

        this.emit("debug", `DAVE transition executed (v${oldVersion} -> v${this.daveProtocolVersion}, ID: ${transitionID})`);

        this.reinitializing = false;
        this.lastTransitionID = transitionID;
        this.#davePendingTransitions.delete(transitionID);
        return true;
    }

    #reinitDaveSession(userID, channelID) {
        // Resetting the session drops its prepared transitions, so ours are dropped too
        this.#davePendingTransitions.clear();
        if(this.daveProtocolVersion > 0) {
            if(this.daveSession) {
                this.daveSession.reinit(this.daveProtocolVersion, userID, channelID);
                this.emit("debug", `DAVE session reinitialized for protocol version ${this.daveProtocolVersion}`);
            } else {
                this.daveSession = new Davey.DAVESession(this.daveProtocolVersion, userID, channelID);
                this.emit("debug", `DAVE session initialized for protocol version ${this.daveProtocolVersion}`);
            }
            // When upgrading, unencrypted packets are still sent until the transition is executed
            if(this.#daveDowngraded) {
                this.daveSession.setPassthroughMode(true);
            }
            this.sendWSBinary(VoiceOPCodes.MLS_KEY_PACKAGE, this.daveSession.getSerializedKeyPackage());
        } else {
            const daveSessionExisted = !!this.daveSession;
            this.daveSession?.reset();
            if(daveSessionExisted) {
                this.daveSession?.setPassthroughMode(true);
                this.emit("debug", "DAVE session reset");
            }
        }
    }

    #sendUnbound() {
        if(!this.piper.encoding && this.piper.dataPacketCount === 0) {
            return this.stopPlaying();
        }

        if((this.current.buffer = this.piper.getDataPacket())) {
            if(this.current.startTime === 0) {
                this.current.startTime = Date.now();
            }
            if(this.current.bufferingTicks > 0) {
                this.current.bufferingTicks = 0;
                this.setSpeaking(1);
            }
        } else if(this.current.options.voiceDataTimeout === -1 || this.current.bufferingTicks < this.current.options.voiceDataTimeout / (4 * this.current.options.frameDuration)) { // wait for data
            if(++this.current.bufferingTicks === 1) {
                this.setSpeaking(0);
            }
            this.current.pausedTime += 4 * this.current.options.frameDuration;
            this.timestamp = (this.timestamp + 3 * this.current.options.frameSize) >>> 0;
            this.current.timeout = setTimeout(this.#send, 4 * this.current.options.frameDuration);
            return;
        } else {
            return this.stopPlaying();
        }

        this.sendAudioFrame(this.current.buffer, this.current.options.frameSize);
        this.current.playTime += this.current.options.frameDuration;
        this.current.timeout = setTimeout(this.#send, this.current.startTime + this.current.pausedTime + this.current.playTime - Date.now());
    }

    [util.inspect.custom]() {
        return Base.prototype[util.inspect.custom].call(this);
    }

    toString() {
        return `[VoiceConnection ${this.channelID}]`;
    }

    toJSON(props = []) {
        return Base.prototype.toJSON.call(this, [
            "channelID",
            "connecting",
            "current",
            "id",
            "paused",
            "playing",
            "ready",
            "volume",
            ...props
        ]);
    }
}

VoiceConnection._converterCommand = converterCommand;

module.exports = VoiceConnection;

/**
 * The state of the currently playing stream
 * @typedef VoiceConnection.CurrentState
 * @prop {VoiceConnection.CurrentStateOptions} options The custom options for the current stream
 * @prop {Number} pausedTime How long the current stream has been paused for, in milliseconds
 * @prop {Number} pausedTimestamp The timestamp of the most recent pause
 * @prop {Number} playTime How long the current stream has been playing for, in milliseconds
 * @prop {Number} startTime The timestamp of the start of the current stream
 */

/**
 * The custom options for the current stream
 * @typedef VoiceConnection.CurrentStateOptions
 * @prop {Array<String>?} encoderArgs Additional encoder parameters to pass to ffmpeg/avconv (after -i)
 * @prop {String?} format The format of the resource. If null, FFmpeg will attempt to guess and play the format. Available options: "dca", "ogg", "webm", "pcm", "opusPackets", null
 * @prop {Number?} frameDuration The resource opus frame duration (required for DCA/Ogg)
 * @prop {Number?} frameSize The resource opus frame size
 * @prop {Boolean?} inlineVolume Whether to enable on-the-fly volume changing. Note that enabling this leads to increased CPU usage
 * @prop {Array<String>?} inputArgs Additional input parameters to pass to ffmpeg/avconv (before -i)
 * @prop {Number?} sampleRate The resource audio sampling rate
 * @prop {Number?} voiceDataTimeout Timeout when waiting for voice data (-1 for no timeout)
 */
