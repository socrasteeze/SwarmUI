/** MobileEnhancements standalone client - generation transport.
 * One long-lived WebSocket to GenerateText2ImageWS, reused across batches (the server keeps listening after a
 * batch; socket_intention 'close' is a 2s grace notice, not a close). The socket is treated as a lossy
 * accelerator, never the source of truth: on socket death with work outstanding we fall back to polling
 * GetCurrentStatus, and on page wake we poll + let the Images tab refresh history to pick up missed finals. */
class MGenSocket {

    constructor() {
        /** The live generate WebSocket, or null. */
        this.socket = null;
        /** The response callback for the latest batch on the reusable socket. */
        this.socketAck = null;
        /** Aggregate queue counters from the latest status frame. */
        this.queueTotal = 0;
        /** Interval handle for the no-socket status polling fallback. */
        this.pollTimer = null;
        /** True while a fallback status request is in flight. */
        this.pollInFlight = false;
        /** Screen wake lock sentinel while generating, or null. */
        this.wakeLock = null;
        /** Timestamp of the last haptic pulse (debounce). */
        this.lastHaptic = 0;
        /** Listeners: fn(kind, data) with kind in 'status'|'progress'|'image'|'discard'|'error'. */
        this.listeners = [];
        document.addEventListener('visibilitychange', () => {
            if (document.hidden) {
                this.stopPolling();
            }
            else {
                this.onWake();
            }
        });
        window.addEventListener('pageshow', () => this.onWake());
    }

    /** Registers a frame listener. */
    onFrame(callback) {
        this.listeners.push(callback);
    }

    /** Emits to all listeners. */
    emit(kind, data) {
        for (let callback of this.listeners) {
            callback(kind, data);
        }
    }

    /** Sends one generation batch. Reuses the open socket when possible, else opens a fresh one via
     * makeWSRequest (which injects session_id and handles invalid-session retry on open). */
    generate(input, onSettled) {
        this.acquireWakeLock();
        if (this.socket && this.socket.readyState == WebSocket.OPEN) {
            let data = Object.assign({}, input);
            data['session_id'] = session_id;
            this.socketAck.finish = onSettled;
            this.socketAck.reused = true;
            try {
                this.socket.send(JSON.stringify(data));
            }
            catch (err) {
                this.socketAck.finish = null;
                onSettled?.();
                this.failed(err);
            }
            return;
        }
        this.socketAck = { finish: onSettled, reused: false };
        this.socket = this.openGenerationSocket('GenerateText2ImageWS', input, this.socketAck);
        // The watcher is bound to the socket it was started for. Without that binding it tested `this.socket`,
        // which any other code path could null (onWake does) - and the null test then failed, so it
        // rescheduled itself forever. Every socket the session ever opened left one of those behind, each
        // waking every 2 seconds for the life of the page.
        let watched = this.socket;
        let closeWatch = () => {
            if (this.socket != watched) {
                return;
            }
            if (!watched || watched.readyState == WebSocket.CLOSED) {
                this.socket = null;
                this.startPollingIfBusy();
                return;
            }
            setTimeout(closeWatch, 2000);
        };
        setTimeout(closeWatch, 2000);
    }

    /** Opens a generation socket and settles the button action on its first response or error. */
    openGenerationSocket(route, input, ack) {
        let settle = () => {
            let finish = ack.finish;
            ack.finish = null;
            finish?.();
        };
        let fail = err => {
            settle();
            this.failed(err);
        };
        try {
            return makeWSRequest(route, input, data => {
                // The server sends status when it claims a batch. On a reused socket, progress and images
                // may still belong to an earlier batch. A close notice does not acknowledge a new batch.
                if (!data.socket_intention && (!ack.reused || data.status)) {
                    settle();
                }
                this.handleFrame(data);
            }, 0, fail);
        }
        catch (err) {
            fail(err);
            return null;
        }
    }

    /** Surfaces a failed generation. This must show the error itself: passing an errorHandle to
     * makeWSRequest REPLACES that helper's default showError path, so anything this swallows is gone.
     * Emitting to listeners is not enough - nothing was subscribed to 'error', which is why a failing
     * generation used to look like the Generate button doing nothing at all. */
    failed(err) {
        console.error('generation failed', err);
        this.releaseWakeLock();
        this.stopPolling();
        this.emit('error', err);
        try {
            showError(`Generation failed: ${err}`);
        }
        catch (e) {
            console.error('could not show generation error', e);
        }
    }

    /** Handles one inbound WS frame (makeWSRequest already routes {error} frames to the error handler). */
    handleFrame(data) {
        if (data.status) {
            this.applyStatus(data);
        }
        if (data.gen_progress) {
            this.emit('progress', data.gen_progress);
        }
        if (data.image) {
            this.haptic();
            this.emit('image', data);
        }
        if (data.discard_indices) {
            this.emit('discard', data.discard_indices);
        }
        // A missing preset skips that cell. The rest of the grid keeps running, so this is a warning, not a failure.
        if (data.grid_skip) {
            console.error(data.grid_skip);
            if (typeof mUI != 'undefined' && mUI.warn) {
                mUI.warn(`${data.grid_skip}`);
            }
        }
    }

    /** Applies a status object (from a WS frame or a GetCurrentStatus poll). */
    applyStatus(data) {
        let s = data.status || {};
        this.queueTotal = (s.waiting_gens || 0) + (s.live_gens || 0) + (s.waiting_backends || 0);
        if (this.queueTotal == 0) {
            this.releaseWakeLock();
            this.stopPolling();
        }
        this.emit('status', data);
    }

    /** Interrupts everything this user has queued or running in this session.
     *
     * `onSettled` runs on both outcomes, so a caller can restore its button without having to guess which
     * one happened. Both outcomes also re-poll status: on success that is how the queue count reaches zero
     * without waiting for the next frame, and on failure it is the only thing that puts the count back to
     * what the server actually has. The caller clears its unfinished tiles optimistically, and a failed
     * interrupt means the batch is still running - the tiles rebuild themselves from the next progress
     * frame (getLiveTile recreates a missing key), so status is the part that needs saying out loud.
     *
     * Before this had an error branch it was a 3-argument call, which meant a refused interrupt went to the
     * global error path while the button, the queue count and the cleared preview all still claimed it had
     * worked. */
    interrupt(onSettled) {
        let settle = () => {
            if (onSettled) {
                onSettled();
            }
        };
        genericRequest('InterruptAll', { 'other_sessions': false }, data => {
            settle();
            this.pollStatus();
        }, 0, error => {
            settle();
            this.pollStatus();
            mUI.warn(`Could not interrupt: ${error}`);
        });
    }

    /** One-shot status poll (used when no socket is open to push status for free). */
    pollStatus() {
        if (this.pollInFlight) {
            return false;
        }
        this.pollInFlight = true;
        genericRequest('GetCurrentStatus', {}, data => {
            this.pollInFlight = false;
            this.applyStatus(data);
            this.startPollingIfBusy();
        }, 0, error => {
            this.pollInFlight = false;
            console.error('status poll failed', error);
            showError(error);
            this.startPollingIfBusy();
        }, 15000);
        return true;
    }

    /** Starts the 3s status polling fallback if work may be outstanding. */
    startPollingIfBusy() {
        if (this.queueTotal > 0 && !this.pollTimer && !document.hidden && (!this.socket || this.socket.readyState != WebSocket.OPEN)) {
            this.pollTimer = setInterval(() => {
                if (document.hidden || (this.socket && this.socket.readyState == WebSocket.OPEN)) {
                    this.stopPolling();
                    return;
                }
                this.pollStatus();
            }, 3000);
        }
    }

    /** Stops the polling fallback. */
    stopPolling() {
        if (this.pollTimer) {
            clearInterval(this.pollTimer);
            this.pollTimer = null;
        }
    }

    /** On page wake: the socket may have died silently (iOS kills sockets on lock/app-switch). Poll once and
     * let listeners (Images tab) refresh history for any finals that arrived while asleep. */
    onWake() {
        if (document.hidden || typeof session_id == 'undefined' || !session_id) {
            return;
        }
        if (!this.socket || this.socket.readyState != WebSocket.OPEN) {
            this.socket = null;
            this.pollStatus();
            this.emit('wake', null);
        }
        if (this.queueTotal > 0) {
            this.acquireWakeLock();
        }
    }

    /** How many cells an axis value string holds. `||` separates cells (LoRAs, presets). Otherwise a comma does.
     * MState.toList only splits on commas, which would count a four-preset axis as one cell. */
    static cellCount(vals) {
        let str = `${vals ?? ''}`;
        if (str.includes('||')) {
            let count = 0;
            for (let part of str.split('||')) {
                if (part.trim() != '') {
                    count++;
                }
            }
            return count;
        }
        return MState.toList(vals).length;
    }

    /** Runs a grid generation over the same WS helper. axes = [{mode, vals}] (vals comma-joined string).
     * opts.rows: preferred contact-sheet row count (0/omitted = Auto). Auto places the axis with the most
     * values first so the sheet is horizontal or square, never vertical (fork owner's rule). A positive
     * rows value prefers that many values on Y when two+ axes are set, and is forwarded as gridRows so a
     * single-axis run can still reshape the contact sheet. Output lands in normal history under the fixed
     * `m-grid` folder - there is no per-run timestamp in the name. */
    runGrid(baseParams, axes, opts = {}, onSettled) {
        let rows = opts && opts.rows ? parseInt(opts.rows, 10) || 0 : 0;
        let sorted;
        if (rows > 0 && axes.length >= 2) {
            let pool = axes.map(a => ({ 'mode': a.mode, 'vals': a.vals,
                'count': MGenSocket.cellCount(a.vals) }));
            let yIdx = pool.findIndex(a => a.count == rows);
            if (yIdx < 0) {
                let best = { 'i': 0, 'd': Infinity };
                for (let i = 0; i < pool.length; i++) {
                    let d = Math.abs(pool[i].count - rows);
                    if (d < best.d) {
                        best = { 'i': i, 'd': d };
                    }
                }
                yIdx = best.i;
            }
            let yAxis = pool.splice(yIdx, 1)[0];
            pool.sort((a, b) => b.count - a.count);
            sorted = [{ 'mode': pool[0].mode, 'vals': pool[0].vals },
                { 'mode': yAxis.mode, 'vals': yAxis.vals }];
            for (let i = 1; i < pool.length; i++) {
                sorted.push({ 'mode': pool[i].mode, 'vals': pool[i].vals });
            }
        }
        else {
            sorted = [...axes].sort((a, b) => MGenSocket.cellCount(b.vals) - MGenSocket.cellCount(a.vals));
        }
        let input = {
            'baseParams': baseParams,
            'gridAxes': sorted.map(a => ({ 'mode': a.mode, 'vals': a.vals })),
            'outputFolderName': 'm-grid',
            'outputType': opts.outputType == 'Just Images' ? 'Just Images' : 'Grid Image',
            'doOverwrite': false,
            'fastSkip': false,
            'generatePage': false,
            'publishGenMetadata': false,
            'dryRun': false,
            'weightOrder': true,
            'continueOnError': true,
            'showOutputs': true,
        };
        if (rows > 0) {
            input['gridRows'] = rows;
        }
        this.acquireWakeLock();
        this.openGenerationSocket('GridGenRun', input, { finish: onSettled, reused: false });
    }

    /** Debounced haptic pulse on image completion. */
    haptic() {
        let now = Date.now();
        if (navigator.vibrate && now - this.lastHaptic > 500 && localStorage.getItem('m_client_haptics') != 'off') {
            this.lastHaptic = now;
            navigator.vibrate(10);
        }
    }

    /** Acquires (or re-acquires) the screen wake lock while generating. Best-effort. */
    acquireWakeLock() {
        if (!navigator.wakeLock || this.wakeLock) {
            return;
        }
        navigator.wakeLock.request('screen').then(lock => {
            this.wakeLock = lock;
            lock.addEventListener('release', () => {
                this.wakeLock = null;
            });
        }).catch(() => { });
    }

    /** Releases the wake lock when idle. Best-effort, like the acquire: a failed release is not worth a toast
     *  (the lock drops on its own when the page is hidden or unloaded), but it is worth a console line - a
     *  silently swallowed one looks identical to a screen that just will not sleep. */
    releaseWakeLock() {
        if (this.wakeLock) {
            this.wakeLock.release().catch(err => console.log(`wake lock release failed (${err})`));
            this.wakeLock = null;
        }
    }
}

mGen = new MGenSocket();
