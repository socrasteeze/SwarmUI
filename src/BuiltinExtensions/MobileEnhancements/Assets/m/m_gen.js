/** MobileEnhancements standalone client - generation transport.
 * One long-lived WebSocket to GenerateText2ImageWS, reused across batches (the server keeps listening after a
 * batch; socket_intention 'close' is a 2s grace notice, not a close). The socket is treated as a lossy
 * accelerator, never the source of truth: on socket death with work outstanding we fall back to polling
 * GetMyGenerationStatus. Polls also recover jobs started in an earlier tab or session. */
class MGenSocket {

    constructor() {
        /** The live generate WebSocket, or null. */
        this.socket = null;
        /** The response callback for the latest batch on the reusable socket. */
        this.socketAck = null;
        /** Number of active jobs in the latest status response. */
        this.queueTotal = 0;
        /** Last confirmed jobs, or null while status is unknown. */
        this.jobs = null;
        /** Last confirmed job IDs, retained through transport loss. */
        this.lastJobs = [];
        /** Jobs acknowledged by the socket since the last status request began. */
        this.acknowledgedJobs = new Set();
        /** Interval handle for the no-socket status polling fallback. */
        this.pollTimer = null;
        /** True while a fallback status request is in flight. */
        this.pollInFlight = false;
        /** A new reconciliation was requested during the current poll. */
        this.pollAgain = false;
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

    /** Sends one generation batch. A failed send leaves acceptance unknown. */
    generate(input, onSettled, canSend) {
        this.acquireWakeLock();
        if (this.socket && this.socket.readyState == WebSocket.OPEN && !this.socketAck.finish) {
            let data = Object.assign({}, input);
            data['session_id'] = session_id;
            this.socketAck.finish = onSettled;
            try {
                this.socket.send(JSON.stringify(data));
            }
            catch (err) {
                this.socketAck.finish = null;
                onSettled?.();
                this.socket = null;
                this.reconnect();
            }
            return;
        }
        this.socketAck = { finish: onSettled };
        this.socket = this.openGenerationSocket('GenerateText2ImageWS', input, this.socketAck, canSend);
    }

    /** Opens a generation socket and settles the button action on its first response or error. */
    openGenerationSocket(route, input, ack, canSend) {
        let settle = () => {
            let finish = ack.finish;
            ack.finish = null;
            finish?.();
        };
        try {
            let address = getWSAddress();
            if (!address) {
                throw new Error('WebSocket address unavailable');
            }
            let socket = new WebSocket(`${address}/API/${route}`);
            let disconnected = false;
            let expectedClose = false;
            let lost = () => {
                if (disconnected) {
                    return;
                }
                disconnected = true;
                if (this.socket == socket) {
                    this.socket = null;
                }
                settle();
                this.reconnect();
            };
            socket.onopen = () => {
                if (canSend && !canSend()) {
                    expectedClose = true;
                    settle();
                    socket.close();
                    return;
                }
                try {
                    socket.send(JSON.stringify(Object.assign({}, input, { 'session_id': session_id })));
                }
                catch (err) {
                    lost();
                }
            };
            socket.onmessage = event => {
                if (disconnected) {
                    return;
                }
                let data;
                try {
                    data = JSON.parse(event.data);
                }
                catch (err) {
                    lost();
                    socket.close();
                    return;
                }
                if (data.error) {
                    if (!data.job_id) {
                        settle();
                    }
                    if (data.error_id == 'invalid_session_id') {
                        lost();
                        return;
                    }
                    this.failed(data.error);
                    return;
                }
                if (data.status && data.job_id) {
                    expectedClose = false;
                    this.acknowledgedJobs.add(data.job_id);
                    settle();
                }
                if (data.socket_intention == 'close' || data.success == 'complete') {
                    expectedClose = true;
                }
                this.handleFrame(data);
            };
            socket.onerror = lost;
            socket.onclose = event => {
                if (expectedClose && event?.wasClean && !ack.finish) {
                    disconnected = true;
                    if (this.socket == socket) {
                        this.socket = null;
                    }
                    this.pollStatus();
                    return;
                }
                lost();
            };
            return socket;
        }
        catch (err) {
            settle();
            this.reconnect();
            return null;
        }
    }

    /** Looks for work after a transport loss without resending the request. */
    reconnect() {
        this.jobs = null;
        this.emit('reconnecting', null);
        this.pollStatus();
        this.startPollingIfBusy();
    }

    /** Surfaces a generation failure reported by the server. */
    failed(err) {
        console.error('generation failed', err);
        this.releaseWakeLock();
        this.jobs = null;
        this.pollStatus();
        this.startPollingIfBusy();
        this.emit('error', err);
        try {
            showError(`Generation failed: ${err}`);
        }
        catch (e) {
            console.error('could not show generation error', e);
        }
    }

    /** Handles a generation frame from an active socket. */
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

    /** Generation socket status is a prompt to reconcile the authoritative job list. */
    applyStatus(data) {
        this.pollStatus();
    }

    /** Cancels only the jobs shown by the queue or acknowledged on this tab. */
    interrupt(onSettled) {
        let ids = [...new Set([...(this.jobs || this.lastJobs).map(job => job.job_id), ...this.acknowledgedJobs])];
        if (!ids.length) {
            onSettled?.();
            this.pollStatus();
            return;
        }
        genericRequest('InterruptMyGeneration', { 'job_ids': ids }, data => {
            onSettled?.();
            this.pollStatus();
        }, 0, error => {
            onSettled?.();
            this.pollStatus();
            mUI.warn(`Could not interrupt: ${error}`);
        });
    }

    /** Reconciles the user's jobs, even when a socket appears open. */
    pollStatus() {
        if (document.hidden || typeof session_id == 'undefined' || !session_id) {
            return false;
        }
        if (this.pollInFlight) {
            this.pollAgain = true;
            return false;
        }
        this.pollInFlight = true;
        let acknowledged = [...this.acknowledgedJobs];
        genericRequest('GetMyGenerationStatus', {}, data => {
            this.pollInFlight = false;
            if (!Array.isArray(data.jobs) || typeof data.count != 'number') {
                this.jobs = null;
                this.emit('reconnecting', null);
                this.startPollingIfBusy();
                return;
            }
            let previous = [...this.lastJobs.map(job => job.job_id), ...acknowledged];
            for (let id of acknowledged) {
                this.acknowledgedJobs.delete(id);
            }
            this.jobs = data.jobs;
            this.lastJobs = data.jobs;
            this.queueTotal = data.count;
            let activeIds = new Set(this.jobs.map(job => job.job_id));
            if (previous.some(id => !activeIds.has(id))) {
                this.emit('finished', null);
            }
            if (this.queueTotal == 0) {
                this.releaseWakeLock();
                this.stopPolling();
            }
            this.emit('status', data);
            this.startPollingIfBusy();
            if (this.pollAgain) {
                this.pollAgain = false;
                this.pollStatus();
            }
        }, 0, error => {
            this.pollInFlight = false;
            this.jobs = null;
            this.emit('reconnecting', null);
            console.error('status poll failed', error);
            this.pollAgain = false;
            this.startPollingIfBusy();
        }, 15000);
        return true;
    }

    /** Keeps one foreground polling loop while work is active or status is unknown. */
    startPollingIfBusy() {
        if ((this.jobs == null || this.queueTotal > 0) && !this.pollTimer && !document.hidden) {
            this.pollTimer = setInterval(() => this.pollStatus(), 3000);
        }
    }

    /** Stops the polling fallback. */
    stopPolling() {
        if (this.pollTimer) {
            clearInterval(this.pollTimer);
            this.pollTimer = null;
        }
    }

    /** Reconciles after the page becomes visible, regardless of socket state. */
    onWake() {
        if (document.hidden || typeof session_id == 'undefined' || !session_id) {
            return;
        }
        this.emit('wake', null);
        this.pollStatus();
        this.startPollingIfBusy();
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

    /** Runs a grid generation over its own socket. axes = [{mode, vals}] (vals comma-joined string).
     * opts.rows: preferred contact-sheet row count (0/omitted = Auto). Auto places the axis with the most
     * values first so the sheet is horizontal or square, never vertical (fork owner's rule). A positive
     * rows value prefers that many values on Y when two+ axes are set, and is forwarded as gridRows so a
     * single-axis run can still reshape the contact sheet. Output lands in normal history under the fixed
     * `m-grid` folder - there is no per-run timestamp in the name. */
    runGrid(baseParams, axes, opts = {}, onSettled, canSend) {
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
        this.openGenerationSocket('GridGenRun', input, { finish: onSettled }, canSend);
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
