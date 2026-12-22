import { q, qa, ElemJS } from "/static/js/elemjs/elemjs.js";
import { SubscribeButton } from "/static/js/modules/SubscribeButton.js";

const videoElement = q("#video");
videoElement.setAttribute("fetchpriority", "low");
const audioElement = q("#audio");
// Buffer audio aggressively
audioElement.setAttribute("fetchpriority", "high");
audioElement.preload = "auto";

// Make video focusable
videoElement.setAttribute("tabindex", "0");

// Get instance for proxy rewrite
window.instanceOrigin = new URL(window.instanceOrigin).origin;

// Track proxy use
const proxyApplied = new Map();

let userInteracted = false;
document.addEventListener("click", () => { userInteracted = true; alignStreams(); }, { once: true });

let syncCheckInterval = null;
let playAbortController = null;
const videoFormats = new Map();
const audioFormats = [];

[...data.formatStreams, ...data.adaptiveFormats].forEach(f => {
    f.isAdaptive = f.type.startsWith("video");
    if (f.type.startsWith("video")) {
        videoFormats.set(f.itag, f);
    } else {
        audioFormats.push(f);
    }
});

// --- pre-warm all known origins ---
videoFormats.forEach(vf => warmup(vf.url));
audioFormats.forEach(af => warmup(af.url));
warmup(window.instanceOrigin);

// Update src from initial url page load
try {
    const src = videoElement.querySelector('source')?.src
    const itag = videoElement.dataset.itag
    const vf = itag && videoFormats.get(itag)
    if (vf && src) vf.url = src
} catch {}

function getBestAudioFormat() {
    function parseXtags(url) {
        const urlParams = new URLSearchParams(url.split('?')[1] ?? '');
        const xtags = urlParams.get('xtags') ?? '';
        const parts = xtags.split(':');
        let language = 'unknown';
        let content = 'unknown';
        for (const part of parts) {
            if (part.startsWith('lang=')) {
                language = part.replace('lang=', '');
                if (language.includes('-')) language = language.split('-')[0];
            }
            if (part.startsWith('acont=')) content = part.replace('acont=', '');
        }
        return { language, content };
    }

    let best = null;

    for (const f of audioFormats) {
        if (!isValidUrl(f.url)) continue;
        const { language, content } = parseXtags(f.url);
        if (language === 'en' && content === 'original') {
            if (!best || f.bitrate > best.bitrate) {
                best = f;
            }
        }
    }

    if (!best) {
        for (const f of audioFormats) {
            if (!isValidUrl(f.url)) continue;
            const { language } = parseXtags(f.url);
            if (language === 'en') {
                if (!best || f.bitrate > best.bitrate) {
                    best = f;
                }
            }
        }
    }

    if (!best) {
        for (const f of audioFormats) {
            if (!isValidUrl(f.url)) continue;
            if (!best || f.bitrate > best.bitrate) {
                best = f;
            }
        }
    }

    return best;
}

function isValidUrl(string) {
    try {
        new URL(string);
        return true;
    } catch (_) {
        return false;
    }
}

const warmedOrigins = new Set();

function warmup(url) {
    try {
        const origin = new URL(url).origin;
        if (warmedOrigins.has(origin)) return; // already done
        warmedOrigins.add(origin);

        // Preconnect: TCP + TLS
        const preconnectLink = document.createElement("link");
        preconnectLink.rel = "preconnect";
        preconnectLink.href = origin;
        document.head.appendChild(preconnectLink);

        // DNS prefetch
        const dnsLink = document.createElement("link");
        dnsLink.rel = "dns-prefetch";
        dnsLink.href = origin;
        document.head.appendChild(dnsLink);

    } catch {}
}

function rewriteToProxyUrl(url) {
    try {
        if (!url.startsWith("http")) url = "https:" + url;
        const u = new URL(url);

        if (!u.hostname.endsWith("googlevideo.com")) return url; // only rewrite GoogleVideo URLs
        u.hostname = new URL(window.instanceOrigin).hostname;
        u.searchParams.delete("host"); // remove original host param
        console.log("[DEBUG] Rewritten proxy URL:", u.href);
        return u.href;
    } catch (err) {
        console.error("[DEBUG] Failed to rewrite URL:", url, err);
        return url;
    }
}

function getActiveUrl(url) {
    if (proxyApplied.get(url)) {
        return rewriteToProxyUrl(url);
    }
    return url;
}

function isCurrentVideoProxied() {
    const currentSrc = videoElement.src;
    if (!currentSrc) return false;
    // Check if any URL in proxyApplied map matches the pattern of current video
    for (const [url, applied] of proxyApplied.entries()) {
        if (applied && url && videoElement.src && videoElement.src.includes(window.instanceOrigin)) {
            return true;
        }
    }
    // Also check if the current src is already a proxied URL
    return currentSrc.includes(window.instanceOrigin);
}

async function loadMediaWithRetry(mediaElement, url, retries = 6) {
    let attempt = 0;
    let locked = false;
    let triedInstanceProxy = false;


    function tryLoad() {
        mediaElement.src = url;
        mediaElement.load();

        mediaElement.onplaying = () => { locked = true; };
        mediaElement.oncanplay = () => { locked = true; };

        mediaElement.onerror = async (e) => {
            if (locked) return;
            attempt++;

            // Determine if error is 403 or not supported
            const shouldRetryWithProxy = !triedInstanceProxy && (
                e?.target?.error?.code === 4 || // MEDIA_ERR_SRC_NOT_SUPPORTED
                e?.target?.error?.code === 1 // MEDIA_ERR_ABORTED or treat as forbidden
            );

            if (shouldRetryWithProxy) {
                triedInstanceProxy = true;
                proxyApplied.set(url, true);
                console.log("[DEBUG] Media error, retrying with instance proxy...");

                url = rewriteToProxyUrl(url);
                attempt = 0; // reset attempts for proxy
                tryLoad();
                return;
            }

            if (attempt < retries) {
                setTimeout(tryLoad, 1000 * attempt); // gradual backoff
            } else {
                console.error("Failed to load media after", retries, "attempts.");
            }
        };
    }

    tryLoad();
}

function alignStreams() {
    if (!audioElement.src || !videoElement.src) return;

    const drift = Math.abs(videoElement.currentTime - audioElement.currentTime);
    if (drift < 0.2) return;

    const t = (!videoElement.paused && !audioElement.paused && drift < 0.5)
        ? null
        : Math.max(videoElement.currentTime, audioElement.currentTime);

    if (t !== null) {
        audioElement.currentTime = t;
        videoElement.currentTime = t;
    }
}


let pipReady = false;

document.addEventListener("visibilitychange", async () => {
    const video = document.querySelector("video");
    if (!video || !document.pictureInPictureEnabled) return;

    if (document.hidden && !document.pictureInPictureElement && !video.paused) {
        if (!pipReady) {
            console.warn("PiP blocked. Waiting for user gesture to enable re-entry.");
            return;
        }

        try {
            await video.requestPictureInPicture();
        } catch (err) {
            console.error("PiP request failed:", err);
        }
    }
});

document.addEventListener("leavepictureinpicture", () => {
    pipReady = false;
});

document.addEventListener("click", () => {
    pipReady = true;
});

const audioContext = new AudioContext();

class FormatLoader {
    constructor() {
        this.npv = videoFormats.get(videoElement.getAttribute("data-itag"));
        this.npa = null;

        // --- attach best audio if video has no audio ---
        const hasAudio = this.npv.type && (this.npv.type.includes("mp4a") || this.npv.type.includes("audio"));
        if (!hasAudio) {
            const bestAudio = getBestAudioFormat();
            if (bestAudio) this.npa = bestAudio;
        }

        // Load media immediately
        requestAnimationFrame(() => this.update());
    }

    play(itag, isQualitySwitch = false) {
        this.npv = videoFormats.get(itag);
        this.npa = null;

        const hasAudio = this.npv.type && (this.npv.type.includes("mp4a") || this.npv.type.includes("audio"));
        if (!hasAudio) {
            const bestAudio = getBestAudioFormat();
            if (bestAudio && bestAudio.url !== this.npv.url) this.npa = bestAudio;
        }

        this.update(isQualitySwitch);
    }

    update(isQualitySwitch = false) {
        if (!userInteracted) return;
        cleanupSync();

        const lastTime = isQualitySwitch ? videoElement.currentTime : null;

        if (!this.npv.url) {
            console.error("No URL for video format! Cannot load.");
            return;
        }

        if (isQualitySwitch) {
            videoElement.pause();
            stopSyncCheck();

            // Preserve proxy state when switching quality
            const wasProxied = isCurrentVideoProxied();
            if (wasProxied) {
                proxyApplied.set(this.npv.url, true);
                if (this.npa) {
                    proxyApplied.set(this.npa.url, true);
                }
            }

            let videoReady = false;
            let audioReady = false;

            const tryResume = () => {
                if (videoReady && (audioReady || !this.npa)) {
                    if (lastTime !== null) videoElement.currentTime = lastTime;
                    videoElement.play().catch(() => {});

                    if (this.npa) {
                        if (lastTime !== null) audioElement.currentTime = lastTime;
                        audioElement.play().catch(() => {});
                    }

                    startSyncCheck();
                }
            };

            const activeVideoUrl = getActiveUrl(this.npv.url);
            videoElement.src = activeVideoUrl;
            videoElement.load();
            videoElement.addEventListener('canplaythrough', () => {
                videoReady = true;
                tryResume();
            }, { once: true });

            if (this.npa) {
                audioElement.src = getActiveUrl(this.npa.url);
                audioElement.load();
                audioElement.addEventListener('canplaythrough', () => {
                    audioReady = true;
                    tryResume();
                }, { once: true });
            } else {
                audioElement.pause();
                audioElement.removeAttribute("src");
                audioReady = true;
            }

        } else {
            loadMediaWithRetry(videoElement, getActiveUrl(this.npv.url));

            if (this.npa) loadMediaWithRetry(audioElement, getActiveUrl(this.npa.url));
            else {
                audioElement.pause();
                audioElement.removeAttribute("src");
            }
        }
    }
}

const formatLoader = new FormatLoader();

if (formatLoader.npa?.url) {
    audioElement.src = formatLoader.npa.url;
    audioElement.preload = "auto";
    audioElement.load();
}

class PlayManager {
    constructor(media, isAudio) {
        this.media = media;
        this.isAudio = isAudio;
    }

    isActive() {
        return !this.isAudio || formatLoader.npa;
    }

    play() {
        if (this.isActive()) this.media.play();
    }

    pause() {
        if (this.isActive()) this.media.pause();
    }
}

const playManagers = {
    video: new PlayManager(videoElement, false),
    audio: new PlayManager(audioElement, true)
};

class QualitySelect extends ElemJS {
    constructor() {
        super(q("#quality-select"));
        this.initialized = false;

        // Defer until DOM & videoFormats ready
        requestAnimationFrame(() => {
            const saved = localStorage.getItem("lastQuality");

            // Only set value if the option exists
            if (saved && this.element.querySelector(`option[value="${saved}"]`)) {
                this.element.value = saved;

                if (videoElement.readyState >= 1) {
                    formatLoader.play(saved, true);
                } else {
                    videoElement.addEventListener("loadedmetadata", () => {
                        formatLoader.play(saved, true);
                    }, { once: true });
                }
            }

            this.initialized = true;
        });

        this.on("input", this.setFormat.bind(this));
    }

    setFormat() {
        if (!this.initialized) return;

        const itag = this.element.value;
        localStorage.setItem("lastQuality", itag);

        formatLoader.play(itag, true);
        videoElement.focus();
    }
}

new QualitySelect();

// Throttle media sync
function throttle(func, delay) {
    let last = 0;
    return (...args) => {
        const now = performance.now();
        if (now - last > delay) {
            last = now;
            func(...args);
        }
    };
}

let syncCheckFn = null;

function startSyncCheck() {
    if (!formatLoader.npa || audioElement.readyState < 3) return;

    const driftThreshold = 0.3;
    const syncInterval = 300;

    // Cancel any existing sync listener
    if (syncCheckFn) {
        videoElement.removeEventListener('timeupdate', syncCheckFn);
    }

    const sync = throttle(() => {
        if (videoElement.paused || audioElement.paused) return;

        const videoTime = videoElement.currentTime;
        const audioTime = audioElement.currentTime;
        const drift = videoTime - audioTime;

        if (Math.abs(drift) > driftThreshold && videoElement.playbackRate <= 1) {
            // Check if audio buffer is sufficient before correcting
            const ranges = audioElement.buffered;
            const last = ranges.length - 1;
            const bufferLead = last >= 0 && videoTime >= ranges.start(last) - 0.05 && videoTime <= ranges.end(last)
                ? ranges.end(last) - videoTime
                : 0;

            const minBufferLead = 2.0;

            if (bufferLead >= minBufferLead) {
                const wasMuted = audioElement.muted;
                audioElement.muted = true;
                audioElement.currentTime = videoTime;
                requestAnimationFrame(() => { audioElement.muted = wasMuted; });
            }
        }
    }, syncInterval);

    syncCheckFn = sync;
    videoElement.addEventListener('timeupdate', sync);
}


function stopSyncCheck() {
    if (syncCheckFn) {
        videoElement.removeEventListener('timeupdate', syncCheckFn);
        syncCheckFn = null;
    }
    if (syncCheckInterval) {
        clearInterval(syncCheckInterval);
        syncCheckInterval = null;
    }
}

function cleanupSync() {
    stopSyncCheck();
}

videoElement.addEventListener("play", startSyncCheck);
videoElement.addEventListener("pause", stopSyncCheck);

function playbackIntervention(event) {
    const target = event.target;
    const other = target === videoElement ? audioElement : videoElement;

    // Prevent race while media is buffering or not ready
    if (target.readyState < 2) return;

    // Ensure audio follows video on native play/pause
    if (target === videoElement) {
        if (event.type === "play" && formatLoader.npa && audioElement.paused) {
            audioElement.currentTime = videoElement.currentTime;
            audioElement.play().catch(() => {});
        } else if (event.type === "pause" && formatLoader.npa && !audioElement.paused) {
            // Cancel any pending play operations
            if (playAbortController) {
                playAbortController.abort();
                playAbortController = null;
            }
            audioElement.pause();
        }
    }

    // Sync audio for manual seeks
    if (audioElement.src) {
        if (event.type === "seeked") {
            const targetTime = target.currentTime;
            other.currentTime = targetTime;

            setTimeout(() => {
                if (Math.abs(videoElement.currentTime - audioElement.currentTime) > 0.1) {
                    videoElement.currentTime = targetTime;
                    audioElement.currentTime = targetTime;
                }
            }, 100);
        } else if (event.type === "play") {
            if (other.readyState >= 2) {
                playManagers[other.tagName.toLowerCase()].play();
            }
        } else if (event.type === "pause") {
            other.pause();
        } else if (event.type === "ratechange") {
            other.playbackRate = target.playbackRate;
        }
    }
}

async function waitForAudioThenPlay(videoEl, audioEl, signal) {
    const wasPaused = videoEl.paused;

    if (!wasPaused && videoEl.readyState >= 3 && (!formatLoader.npa || (audioEl.readyState >= 3 && audioEl.src))) return;
    if (!formatLoader.npa) {
        await videoEl.play();
        return;
    }

    const requiredBuffer = 3;
    const resumeTimeout = 2000; // 2s max if resuming from pause

    const getBufferedAhead = (media, time) => {
        const ranges = media.buffered;
        for (let i = 0; i < ranges.length; i++) {
            const start = ranges.start(i);
            const end = ranges.end(i);
            if (time >= start - 0.05 && time <= end) return end - time;
        }
        return 0;
    };

    // Early check: if buffer is already sufficient, proceed immediately
    if (getBufferedAhead(audioEl, videoEl.currentTime) >= requiredBuffer) {
        audioEl.currentTime = videoEl.currentTime;
        try { await audioEl.play(); } catch {}
        try { await videoEl.play(); } catch {}
        startSyncCheck();
        return;
    }

    await new Promise((resolve, reject) => {
        const startTime = performance.now();

        const check = () => {
            if (signal?.aborted) return reject(new DOMException('Aborted', 'AbortError'));

            // Primary checks: multiple detection strategies to catch ready state early

            // 1. Buffer ahead check - most reliable
            if (getBufferedAhead(audioEl, videoEl.currentTime) >= requiredBuffer) return resolve();

            // 2. ReadyState check - if both are HAVE_FUTURE_DATA or better, media is ready
            if (videoEl.readyState >= 3 && audioEl.readyState >= 3) return resolve();

            // 3. Fallback timeout - if resuming from pause and timeout exceeded, proceed anyway
            if (wasPaused && performance.now() - startTime >= resumeTimeout) return resolve();

            requestAnimationFrame(check);
        };

        check();
    });

    audioEl.currentTime = videoEl.currentTime;
    try { await audioEl.play(); } catch {}
    try { await videoEl.play(); } catch {}
    startSyncCheck();
}

function debounce(func, wait) {
    let timeoutId;
    return (...args) => {
        clearTimeout(timeoutId);
        timeoutId = setTimeout(() => func(...args), wait);
    };
}

const debouncedPlaybackIntervention = debounce(playbackIntervention, 100);
["pause", "play", "seeked"].forEach(eventName =>
    videoElement.addEventListener(eventName, debouncedPlaybackIntervention)
);
// Debounce waiting/stalled to prevent buffering loop: these events fire frequently during buffering
// and can cause cascading state changes without throttling
const debouncedPlaybackInterventionWaiting = debounce(playbackIntervention, 500);
["waiting", "stalled"].forEach(eventName => {
    videoElement.addEventListener(eventName, debouncedPlaybackInterventionWaiting);
    audioElement.addEventListener(eventName, debouncedPlaybackInterventionWaiting);
});
["canplaythrough", "ratechange"].forEach(eventName => {
    videoElement.addEventListener(eventName, playbackIntervention);
    audioElement.addEventListener(eventName, playbackIntervention);
});

// Error handling
videoElement.addEventListener("error", (e) => {
    console.error("Video loading error:", e);
});
audioElement.addEventListener("error", (e) => {
    console.error("Audio loading error:", e);
});

// Loading feedback
videoElement.addEventListener("waiting", () => console.log("Video buffering..."));
audioElement.addEventListener("waiting", () => console.log("Audio buffering..."));

// Fix reverb on buffering mid-playback
let wasPlayingBeforeBuffer = false;

videoElement.addEventListener("waiting", () => {
    if (!videoElement.paused && videoElement.currentTime > 0) {
        wasPlayingBeforeBuffer = true;

        if (!audioElement.paused && formatLoader.npa) {
            audioElement.muted = true;
        }
    }
});

videoElement.addEventListener("playing", () => {
    if (wasPlayingBeforeBuffer && formatLoader.npa) {
        wasPlayingBeforeBuffer = false;
        audioElement.muted = false;
        // Only re-sync audio if the target is actually buffered.
        // On bandwidth-starved connections, this seek would land on
        // consumed data (no buffer), forcing audio to stall again →
        // video plays ahead → drift monitor pauses/re-resumes →
        // `playing` fires → seek misses again → flapping cycle.
        // The drift monitor (Chrome 0.15s, Firefox 0.3s) corrects
        // naturally when enough buffer accumulates, so skipping the
        // seek here is safe — at worst ~2 frames of desync.
        const t = videoElement.currentTime;
        const b = audioElement.buffered;
        for (let i = 0; i < b.length; i++) {
            if (t >= b.start(i) - 0.1 && t <= b.end(i)) {
                audioElement.currentTime = t;
                break;
            }
        }
    }
});

// Smooth seek for DASH audio/video
let freezePlayback = false
let shouldResume = false

videoElement.addEventListener("seeking", async () => {
    if (!formatLoader.npa) return;

    // Cancel any pending play operations
    if (playAbortController) {
        playAbortController.abort();
        playAbortController = null;
    }

    freezePlayback = true;
    shouldResume = !videoElement.paused;

    videoElement.pause();
    audioElement.pause();

    await waitForAudioThenPlay(videoElement, audioElement);

    freezePlayback = false;
    shouldResume = false;
});


function resumeWhenBuffered() {
    if (!freezePlayback || !shouldResume) return;

    const ranges = audioElement.buffered;
    const last = ranges.length - 1;
    const bufferLead = last >= 0 && videoElement.currentTime >= ranges.start(last) - 0.05 && videoElement.currentTime <= ranges.end(last)
        ? ranges.end(last) - videoElement.currentTime
        : 0;

    if (bufferLead >= 3) {
        freezePlayback = false;
        shouldResume = false;

        audioElement.currentTime = videoElement.currentTime;
        videoElement.play().catch(() => {});
        audioElement.play().catch(() => {});
    } else if (freezePlayback && shouldResume) {
        // Only continue if state is still valid
        requestAnimationFrame(resumeWhenBuffered);
    }
}

document.addEventListener("visibilitychange", () => {
    if (!formatLoader.npa) return;
    if (document.hidden) return;
    if (videoElement.paused) return;

    const drift = Math.abs(videoElement.currentTime - audioElement.currentTime);
    if (drift < 0.2) return;

    // Cancel any pending play operations
    if (playAbortController) {
        playAbortController.abort();
        playAbortController = null;
    }

    freezePlayback = true;
    shouldResume = true;

    videoElement.pause();
    audioElement.pause();

    resumeWhenBuffered();
});

videoElement.addEventListener("seeking", () => {
    requestAnimationFrame(resumeWhenBuffered)
})

// Drift detection and correction during playback

// Detect browsers
const isChrome = typeof navigator !== "undefined" && /chrome|chromium/i.test(navigator.userAgent);
const isFirefox = typeof navigator !== "undefined" && /firefox/i.test(navigator.userAgent);

let resetDriftLock = () => {};

const chromedriftThreshold = 0.15;        // Chrome threshold
const firefoxDriftThreshold = 0.3;  // Firefox threshold
const minBufferLead = 2.0;
const firefoxMaxJump = 2.0;

let lastFirefoxCorrection = 0;
const firefoxCorrectionCooldown = 500; // ms

// Chrome: frame-accurate drift monitoring
if (isChrome) {
    let driftLocked = false;
    let resumeCheckRunning = false;
    let savedPlaybackRate = 1.0;
    let savedMuted = false;
    let resumeCheckTimeout = null;

    function monitorDrift(now, metadata) {
        if (!formatLoader.npa || freezePlayback) {
            videoElement.requestVideoFrameCallback(monitorDrift);
            return;
        }

        const videoTime = metadata.mediaTime;
        const audioTime = audioElement.currentTime;
        const drift = videoTime - audioTime;

        const ranges = audioElement.buffered;
        const last = ranges.length - 1;

        const bufferLead = last >= 0 && videoTime >= ranges.start(last) - 0.05 && videoTime <= ranges.end(last)
            ? ranges.end(last) - videoTime
            : 0;

        if (!driftLocked && Math.abs(drift) > chromedriftThreshold && videoElement.playbackRate <= 1) {
            if (bufferLead >= minBufferLead) {
                audioElement.currentTime = videoTime;
            } else {
                driftLocked = true;
                savedPlaybackRate = videoElement.playbackRate;
                savedMuted = audioElement.muted;

                videoElement.playbackRate = 0.0625;
                audioElement.playbackRate = 0.0625;
                audioElement.muted = true;

                videoElement.pause();
                startResumeMonitor();
            }
        }

        videoElement.requestVideoFrameCallback(monitorDrift);
    }

    function startResumeMonitor() {
        if (resumeCheckRunning) return;

        resumeCheckRunning = true;

        const checkInterval = 250;

        const check = () => {
            const ranges = audioElement.buffered;
            const last = ranges.length - 1;

            const bufferLead = last >= 0 && videoElement.currentTime >= ranges.start(last) - 0.05 && videoElement.currentTime <= ranges.end(last)
                ? ranges.end(last) - videoElement.currentTime
                : 0;

            if (bufferLead >= minBufferLead + 1.0) {
                audioElement.currentTime = videoElement.currentTime;

                videoElement.playbackRate = savedPlaybackRate;
                audioElement.playbackRate = savedPlaybackRate;
                audioElement.muted = savedMuted;

                videoElement.play().catch(() => {});
                audioElement.play().catch(() => {});

                driftLocked = false;
                resumeCheckRunning = false;
                resumeCheckTimeout = null;

                return;
            }

            resumeCheckTimeout = setTimeout(check, bufferLead < 1.0 ? 500 : checkInterval);
        };

        check();
    }

    resetDriftLock = () => {
        driftLocked = false;
        resumeCheckRunning = false;

        if (resumeCheckTimeout) {
            clearTimeout(resumeCheckTimeout);
            resumeCheckTimeout = null;
        }

        videoElement.playbackRate = savedPlaybackRate;
        audioElement.playbackRate = savedPlaybackRate;
        audioElement.muted = savedMuted;
    };

    videoElement.requestVideoFrameCallback(monitorDrift);
}

// Firefox logic: setInterval loop
if (isFirefox) {
    const firefoxDriftInterval = setInterval(() => {
        // Skip if not ready or playback is frozen/paused
        if (
            !formatLoader.npa ||
            freezePlayback ||
            videoElement.paused ||
            audioElement.paused ||
            videoElement.readyState < 3 ||               // wait until video can play
            (formatLoader.npa && audioElement.readyState < 3) // wait until audio can play
        ) return;

        const now = performance.now();
        if (now - lastFirefoxCorrection < firefoxCorrectionCooldown) return;

        const drift = videoElement.currentTime - audioElement.currentTime;

        const ranges = audioElement.buffered;
        const last = ranges.length - 1;
        const bufferLead = last >= 0 && videoElement.currentTime >= ranges.start(last) - 0.05 && videoElement.currentTime <= ranges.end(last)
            ? ranges.end(last) - videoElement.currentTime
            : 0;

        if (
            audioElement.readyState >= 3 &&
            bufferLead >= minBufferLead &&
            Math.abs(drift) > firefoxDriftThreshold
        ) {
            if (Math.abs(drift) > firefoxMaxJump) {
                // large drift: jump immediately
                videoElement.currentTime = audioElement.currentTime;
            } else {
                // small drift: adjust gradually
                videoElement.currentTime += drift * 0.5;
            }

            lastFirefoxCorrection = now;
        }
    }, 250); // check every 250ms
}

const observedTargets = new Set();
let playbackStarted = false;

function maybeStartPlayback() {
    if (playbackStarted) return;
    const expected = [videoElement];
    if (formatLoader.npa) expected.push(audioElement);
    if (!expected.every(el => observedTargets.has(el))) return;
    playbackStarted = true;
    videoObserver.disconnect();
    loadMediaWithRetry(videoElement, formatLoader.npv.url);
    if (formatLoader.npa) {
        loadMediaWithRetry(audioElement, formatLoader.npa.url);
    }
}

const videoObserver = new IntersectionObserver((entries) => {
    for (const entry of entries) {
        if (entry.isIntersecting) {
            observedTargets.add(entry.target);
        }
    }
    maybeStartPlayback();
}, { threshold: 0.5 });

videoObserver.observe(videoElement);
if (formatLoader.npa) {
    // #audio has no controls and no visual presence, so viewport
    // intersection can never gate it. Each stream is gated on its own
    // meaningful condition: video on visibility (above), audio on
    // presence here.
    if (audioElement.isConnected) observedTargets.add(audioElement);
    maybeStartPlayback();
}

function relativeSeek(seconds) {
    const t = videoElement.currentTime + seconds;
    videoElement.currentTime = t;
    if (formatLoader.npa) audioElement.currentTime = t;
}

// Throttle play calls on sustained seek events
const debouncedPlayVideo = debounce(async () => {
    if (!userInteracted) return;
    if (!videoElement.paused) return;

    // Abort any pending play operation
    if (playAbortController) {
        playAbortController.abort();
    }
    playAbortController = new AbortController();

    try {
        if (audioContext.state === 'suspended') await audioContext.resume();

        if (formatLoader.npa) {
            await waitForAudioThenPlay(videoElement, audioElement, playAbortController.signal);
        } else {
            await videoElement.play();
        }
    } catch (err) {
        if (err.name === 'AbortError' || playAbortController?.signal.aborted) {
            return; // Expected during rapid seeks or pause — silent ignore
        }
        console.error("Playback failed:", err);
    }
}, 100);

async function playVideo() {
    debouncedPlayVideo();
}

function togglePlaying() {
    if (videoElement.paused) {
        if (!userInteracted) return;
        playVideo();
    } else {
        // Cancel any pending play operations
        if (playAbortController) {
            playAbortController.abort();
            playAbortController = null;
        }
        videoElement.pause();
        if (formatLoader.npa) audioElement.pause(); // also pause separate audio
    }
}

function toggleFullScreen() {
    if (document.fullscreenElement || document.webkitFullscreenElement) {
        (document.exitFullscreen || document.webkitExitFullscreen).call(document);
    } else {
        (videoElement.requestFullscreen || videoElement.webkitRequestFullscreen).call(videoElement);
    }
}

// ðŸ”´ Critical: Track interaction and refocus
videoElement.addEventListener("pointerdown", () => {
    userInteracted = true
    videoElement.focus();
});

videoElement.addEventListener("click", (event) => {
    event.preventDefault();
    togglePlaying();
    videoElement.focus();
});

videoElement.addEventListener("seeking", () => {
    resetDriftLock();
    // Cancel any pending play operations
    if (playAbortController) {
        playAbortController.abort();
        playAbortController = null;
    }

    freezePlayback = true;
    if (formatLoader.npa && !videoElement.paused) {
        shouldResume = true;
        videoElement.pause();
        audioElement.pause();
    }
});

// âœ… Capture spacebar early and forcefully
let isPlaybackActionPending = false;

const keyActions = new Map([
    ["j", () => relativeSeek(-10)],
    ["n", () => relativeSeek(-10)],
    ["k", togglePlaying],
    ["p", togglePlaying],
    [" ", togglePlaying],
    ["e", togglePlaying],
    ["l", () => relativeSeek(10)],
    ["o", () => relativeSeek(10)],
    ["ArrowLeft", () => relativeSeek(-5)],
    ["ArrowRight", () => relativeSeek(5)],
    ["f", toggleFullScreen]
]);

// Use capture phase to intercept spacebar before browser scrolls
document.addEventListener("keydown", async (event) => {
    // Ignore inputs and Ctrl combinations
    if (["INPUT", "SELECT", "TEXTAREA", "BUTTON"].includes(event.target.tagName) || event.ctrlKey) {
        return;
    }

    if (event.key === "k" || event.key === " ") {
        event.preventDefault();

        // Prevent multiple simultaneous playback attempts
        if (isPlaybackActionPending) {
            return; // Skip if already processing a playback action
        }

        isPlaybackActionPending = true;

        // Check if both elements are ready before attempting playback
        if (videoElement.paused && !data.continuous && (videoElement.readyState < 2 || (formatLoader.npa && audioElement.readyState < 2))) {
            console.log("Media not ready, skipping playback attempt");
            isPlaybackActionPending = false;
            return; // prevent further handling but don't play
        }

        // Attempt to play video and audio
        try {
            if (videoElement.paused) {
                if (formatLoader.npa) {
                    // For video+audio, use the alignment-aware playback
                    await waitForAudioThenPlay(videoElement, audioElement);
                } else {
                    // For video-only, play directly
                    await videoElement.play(); // counts as user gesture
                }

                if (audioElement.src && playManagers.audio.isActive() && formatLoader.npa) {
                    try {
                        await audioElement.play();
                    } catch (e) {
                        console.warn("Audio blocked until user gesture:", e);
                    }
                }
            } else {
                // Cancel any pending play operations
                if (playAbortController) {
                    playAbortController.abort();
                    playAbortController = null;
                }
                videoElement.pause();
                audioElement.pause();
            }
        } catch (e) {
            console.warn("Playback blocked by browser:", e);
        } finally {
            // Reset the flag regardless of success or failure
            isPlaybackActionPending = false;
        }

        return; // prevent further handling
    }

    // Other key actions
    const action = keyActions.get(event.key);
    if (action) {
        event.preventDefault();
        action();
    }
}, true); // capture phase: critical for gesture detection


// MediaSession
function updateMediaSession() {
  if (!('mediaSession' in navigator)) return;

  navigator.mediaSession.metadata = null;
  navigator.mediaSession.metadata = new MediaMetadata({
    title: data?.title || document.title,
    artist: data?.author || ''
  });
  navigator.mediaSession.playbackState = videoElement.paused ? 'paused' : 'playing';
}

// Claim on meaningful events only
['play','pause','loadedmetadata','canplay','seeked'].forEach(e =>
  videoElement.addEventListener(e, updateMediaSession)
);

// Override on format/quality switches
const _origPlay = formatLoader.play.bind(formatLoader);
formatLoader.play = (...args) => { _origPlay(...args); requestAnimationFrame(updateMediaSession); };

// Media keys scoped to this tab
if ('mediaSession' in navigator) {
  navigator.mediaSession.setActionHandler('play', togglePlaying);
  navigator.mediaSession.setActionHandler('pause', togglePlaying);
}

// Initial claim
updateMediaSession();

videoElement.setAttribute('preload', 'metadata');
//audioElement.setAttribute('preload', 'metadata');

new SubscribeButton(q("#subscribe"));

// Helper function to seek to timestamp
async function seekToTimestamp(time, href = null) {
    if (isNaN(time)) return;

    // Cancel any pending play operations
    if (playAbortController) {
        playAbortController.abort();
        playAbortController = null;
    }

    // Set times
    videoElement.currentTime = time;

    if (formatLoader.npa?.url) {
        audioElement.src = getActiveUrl(formatLoader.npa.url);
        audioElement.load();
        audioElement.currentTime = time;
        await waitForAudioThenPlay(videoElement, audioElement);
    }

    if (href) {
        window.history.replaceState(null, '', href);
    }
}

// Handle clicks on timestamps in page content (descriptions, etc.)
document.addEventListener('click', async (event) => {
    const timestampEl = (event.target instanceof Element) ? event.target.closest('[data-clickable-timestamp], [data-jump-time]') : null;
    if (!timestampEl) return;

    const time = parseFloat(
        timestampEl.getAttribute('data-clickable-timestamp') ||
        timestampEl.getAttribute('data-jump-time') || '0'
    );
    if (isNaN(time)) return;

    event.preventDefault();
    const href = timestampEl instanceof HTMLAnchorElement ? timestampEl.href : null;
    await seekToTimestamp(time, href);
});

// Handle custom event from comments seeking to timestamps
document.addEventListener('seekToTimestamp', async (event) => {
    const eventData = event['detail'] || {};
    const { time, link } = eventData;
    const href = link instanceof HTMLAnchorElement ? link.href : null;
    await seekToTimestamp(time, href);
});

