<script>
    import { createEventDispatcher } from "svelte";
    import { invalidateDbCache, getDbCacheStatus } from "./dbCache.js";
    import { triggerVibration } from "./audioUtils.js";
    const dispatch = createEventDispatcher();

    const commitRef = process.env.COMMIT_REF || "";
    // Injected at build time by @rollup/plugin-replace (see rollup.config.js)
    const buildTs = __BUILD_TIME__;

    const commitId = commitRef;
    const buildTimestamp = buildTs 
        ? new Date(buildTs).toLocaleString("it-IT", {
            dateStyle: "medium",
            timeStyle: "short"
        }) 
        : "";

    let cacheStatus = getDbCacheStatus();
    let cacheClearedMessage = false;

    function handleClearCache() {
        triggerVibration(60);
        invalidateDbCache();
        cacheStatus = getDbCacheStatus();
        cacheClearedMessage = true;
        setTimeout(() => {
            cacheClearedMessage = false;
        }, 3000);
    }

    function goBack() {
        dispatch("back");
    }
</script>

<main>
    <div class="top-nav">
        <button class="back-button" on:click={goBack} title="Indietro">
            <svg
                viewBox="0 0 24 24"
                fill="none"
                stroke="currentColor"
                stroke-width="2.5"
                stroke-linecap="round"
                stroke-linejoin="round"
                width="24"
                height="24"
            >
                <line x1="19" y1="12" x2="5" y2="12" />
                <polyline points="12 19 5 12 12 5" />
            </svg>
        </button>
    </div>

    <div class="info-view">
        <div class="content">
            <h1 class="title">Sound Pad</h1>
            <p class="description">
                Sound Pad è un'applicazione interattiva per giocare con suoni ed
                immagini, progettata per l'apprendimento e il divertimento.
            </p>

            <div class="version-box">
                {#if commitId}
                <div class="version-row">
                    <span class="label">Commit</span>
                    <span class="value commit">{commitId.slice(0, 7)}</span>
                </div>
                {/if}
                <div class="version-row">
                    <span class="label">Build</span>
                    <span class="value">{buildTimestamp}</span>
                </div>
                <div class="version-row">
                    <span class="label">Cache DB (1h)</span>
                    <span class="value">
                        {cacheStatus.count > 0 ? `${cacheStatus.count} elementi in cache` : "vuota"}
                    </span>
                </div>
                <div class="cache-action-row">
                    <button class="clear-cache-btn" on:click={handleClearCache}>
                        🔄 Invalida Cache DB
                    </button>
                    {#if cacheClearedMessage}
                        <span class="cache-cleared-text">✓ Cache svuotata!</span>
                    {/if}
                </div>
            </div>

            <div class="hardware-section">
                <h2>🎮 Controller Hardware</h2>
                <p>
                    Puoi controllare Sound Pad con un controller Bluetooth fatto in casa! 
                    Usa i tasti <strong>A</strong> e <strong>Spazio</strong> per navigare le schede.
                </p>
                <img 
                    src="soundpad-hw.png" 
                    alt="Controller ESP32 con pulsanti grandi" 
                    class="hardware-image"
                />
                <p class="hardware-link">
                    Costruisci il tuo controller economico e open source!
                    <br />
                    <a href="https://github.com/aphasia0/animal-soundboard" target="_blank" rel="noopener noreferrer">
                        ➡️ Vedi il progetto su GitHub
                    </a>
                </p>
            </div>

            <div class="credit">Sviluppato (Vibecoded) con ❤️</div>
        </div>
    </div>
</main>

<style>
    main {
        width: 100%;
        height: 100vh;
        height: 100dvh;
        overflow: hidden;
        background: #667eea;
        display: flex;
        flex-direction: column;
        align-items: center;
        justify-content: flex-start;
        color: white;
        padding: calc(1rem + env(safe-area-inset-top)) calc(1rem + env(safe-area-inset-right)) calc(1rem + env(safe-area-inset-bottom)) calc(1rem + env(safe-area-inset-left));
        box-sizing: border-box;
    }

    .info-view {
        width: 100%;
        max-width: none;
        flex: 1;
        min-height: 0;
        overflow-y: auto;
        overscroll-behavior: contain;
        padding: 4.5rem clamp(0.3rem, 2vw, 1rem) 1rem;
        box-sizing: border-box;
        position: relative;
    }

    .top-nav {
        position: fixed;
        top: calc(1rem + env(safe-area-inset-top));
        left: calc(1rem + env(safe-area-inset-left));
        z-index: 100;
    }

    .back-button {
        background: rgba(255, 255, 255, 0.9);
        border: none;
        border-radius: 15px;
        width: 3.2rem;
        height: 3.2rem;
        display: flex;
        align-items: center;
        justify-content: center;
        color: #667eea;
        cursor: pointer;
        box-shadow: 0 4px 12px rgba(0, 0, 0, 0.2);
        transition: all 0.2s;
    }

    .back-button:hover {
        background: white;
        transform: translateY(-2px);
    }

    .content {
        background: rgba(255, 255, 255, 0.1);
        backdrop-filter: blur(10px);
        padding: 2rem 1.5rem;
        border-radius: 30px;
        border: 1px solid rgba(255, 255, 255, 0.2);
        text-align: center;
        box-shadow: 0 20px 50px rgba(0, 0, 0, 0.2);
        max-width: 900px;
        margin: 0 auto 1rem;
        width: 100%;
    }

    .title {
        font-size: 2.5rem;
        margin: 0 0 1.5rem;
    }

    .description {
        font-size: 1.2rem;
        line-height: 1.6;
        margin-bottom: 2.5rem;
        color: rgba(255, 255, 255, 0.9);
    }

    .version-box {
        background: rgba(0, 0, 0, 0.2);
        padding: 1.5rem;
        border-radius: 20px;
        font-family: monospace;
        margin-bottom: 1.5rem;
    }

    .version-row {
        display: flex;
        justify-content: space-between;
        margin-bottom: 0.5rem;
    }

    .version-row:last-child {
        margin-bottom: 0;
    }

    .cache-action-row {
        margin-top: 1rem;
        padding-top: 0.8rem;
        border-top: 1px solid rgba(255, 255, 255, 0.15);
        display: flex;
        flex-direction: column;
        align-items: center;
        gap: 0.5rem;
    }

    .clear-cache-btn {
        background: rgba(255, 255, 255, 0.2);
        color: white;
        border: 1px solid rgba(255, 255, 255, 0.3);
        border-radius: 12px;
        padding: 0.5rem 1rem;
        font-size: 0.9rem;
        font-weight: 600;
        cursor: pointer;
        transition: all 0.2s ease;
    }

    .clear-cache-btn:hover {
        background: rgba(255, 255, 255, 0.35);
        transform: translateY(-1px);
    }

    .clear-cache-btn:active {
        transform: translateY(0);
    }

    .cache-cleared-text {
        font-size: 0.85rem;
        color: #4ade80;
        font-weight: 600;
    }

    .label {
        color: rgba(255, 255, 255, 0.6);
    }

    .value {
        color: white;
        font-weight: bold;
    }

    .value.commit {
        font-family: monospace;
        background: rgba(255, 255, 255, 0.15);
        padding: 0.2rem 0.5rem;
        border-radius: 5px;
    }

    .credit {
        font-size: 0.9rem;
        color: rgba(255, 255, 255, 0.7);
    }

    .hardware-section {
        background: rgba(0, 0, 0, 0.2);
        padding: 1.5rem;
        border-radius: 20px;
        margin-bottom: 1.5rem;
    }

    .hardware-section h2 {
        margin: 0 0 1rem;
        font-size: 1.3rem;
    }

    .hardware-section p {
        font-size: 1rem;
        line-height: 1.5;
        margin-bottom: 1rem;
        color: rgba(255, 255, 255, 0.9);
    }

    .hardware-image {
        width: 100%;
        max-width: 300px;
        border-radius: 15px;
        margin: 1rem 0;
        box-shadow: 0 4px 15px rgba(0, 0, 0, 0.3);
    }

    .hardware-link {
        font-size: 0.95rem;
    }

    .hardware-link a {
        color: #FFD93D;
        text-decoration: none;
        font-weight: bold;
        display: inline-block;
        margin-top: 0.5rem;
        padding: 0.5rem 1rem;
        background: rgba(255, 217, 61, 0.2);
        border-radius: 10px;
        transition: all 0.2s;
    }

    .hardware-link a:hover {
        background: rgba(255, 217, 61, 0.4);
    }
</style>
