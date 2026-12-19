<script>
    import { createEventDispatcher, onDestroy, onMount, tick } from "svelte";
    import { scale } from "svelte/transition";
    import { triggerVibration } from "./audioUtils.js";

    export let item = null;
    export let accent = "#39ff14";
    export let pressed = false;
    export let isTouchDevice = false;

    const dispatch = createEventDispatcher();
    const EXIT_CONFIRM_MS = 3000;

    let exitArmed = false;
    let exitArmTimer = null;
    let cardButton;

    onMount(async () => {
        await tick();
        cardButton?.focus({ preventScroll: true });
    });

    onDestroy(() => {
        if (exitArmTimer) clearTimeout(exitArmTimer);
    });

    function pressStart() {
        dispatch("pressstart");
    }

    function pressEnd() {
        dispatch("pressend");
    }

    function handleTouchStart(event) {
        event.preventDefault();
        pressStart();
    }

    function handleTouchEnd(event) {
        event.preventDefault();
        pressEnd();
    }

    // Uscita volontaria: il primo tocco arma il pulsante, il secondo entro
    // 3 secondi esce davvero. Un tocco isolato di un bambino non chiude tutto.
    function handleExit() {
        triggerVibration(45);
        if (exitArmed) {
            if (exitArmTimer) clearTimeout(exitArmTimer);
            exitArmTimer = null;
            dispatch("exit");
            return;
        }
        exitArmed = true;
        exitArmTimer = setTimeout(() => {
            exitArmed = false;
            exitArmTimer = null;
        }, EXIT_CONFIRM_MS);
    }
</script>

<div
    class="fullscreen-shell"
    style="--fullscreen-accent:{accent};"
    role="dialog"
    aria-modal="true"
    aria-label={item ? `Card ${item.name} a tutto schermo` : "Card a tutto schermo"}
>
    {#if item}
        {#key item.id}
            <button
                bind:this={cardButton}
                class="fullscreen-card"
                class:pressed
                class:playing={pressed}
                aria-label={item.name}
                on:mousedown={() => {
                    if (!isTouchDevice) pressStart();
                }}
                on:mouseup={() => {
                    if (!isTouchDevice) pressEnd();
                }}
                on:mouseleave={() => {
                    if (!isTouchDevice) pressEnd();
                }}
                on:touchstart={handleTouchStart}
                on:touchend={handleTouchEnd}
                on:touchcancel={handleTouchEnd}
                in:scale={{ duration: 220, start: 0.985 }}
            >
                <img
                    src={item.image}
                    alt={item.name}
                    class:rounded={!item.image?.endsWith(".svg")}
                    draggable="false"
                />
                <div class="fullscreen-card-name">{item.name}</div>
            </button>
        {/key}
    {/if}

    <div class="fullscreen-exit">
        {#if exitArmed}
            <span class="fullscreen-exit-hint" role="status">
                Premi ancora per uscire
            </span>
        {/if}
        <button
            class="fullscreen-exit-button"
            class:armed={exitArmed}
            on:click={handleExit}
            title={exitArmed ? "Premi ancora per uscire" : "Esci dal tutto schermo"}
            aria-label={exitArmed
                ? "Conferma uscita dal tutto schermo"
                : "Esci dal tutto schermo"}
        >
            <svg
                viewBox="0 0 24 24"
                fill="none"
                stroke="currentColor"
                stroke-width="2.4"
                stroke-linecap="round"
                stroke-linejoin="round"
                width="28"
                height="28"
                aria-hidden="true"
            >
                <line x1="6" y1="6" x2="18" y2="18" />
                <line x1="18" y1="6" x2="6" y2="18" />
            </svg>
        </button>
    </div>
</div>

<style>
    @property --fullscreen-border-angle {
        syntax: "<angle>";
        inherits: false;
        initial-value: 0deg;
    }

    .fullscreen-shell {
        position: fixed;
        inset: 0;
        z-index: 500;
        display: flex;
        width: 100%;
        height: 100vh;
        height: 100dvh;
        padding: env(safe-area-inset-top) env(safe-area-inset-right)
            env(safe-area-inset-bottom) env(safe-area-inset-left);
        background: var(--fullscreen-accent);
        overflow: hidden;
    }

    .fullscreen-card {
        position: relative;
        flex: 1;
        width: 100%;
        min-width: 0;
        min-height: 0;
        margin: 0;
        padding: clamp(0.75rem, 2.5vmin, 2rem);
        border: clamp(10px, 2vmin, 18px) solid var(--fullscreen-accent);
        border-radius: clamp(18px, 3.5vmin, 36px);
        background: #ffffff;
        display: flex;
        flex-direction: column;
        align-items: center;
        justify-content: center;
        overflow: hidden;
        cursor: pointer;
        user-select: none;
        -webkit-user-select: none;
        -webkit-touch-callout: none;
        -webkit-tap-highlight-color: transparent;
        outline: none;
        transition:
            transform 0.1s ease,
            box-shadow 0.1s ease;
    }

    .fullscreen-card.pressed {
        transform: scale(0.992);
    }

    .fullscreen-card.playing {
        border-color: transparent;
        background:
            linear-gradient(#ffffff, #ffffff) padding-box,
            conic-gradient(
                from var(--fullscreen-border-angle),
                var(--fullscreen-accent) 0deg,
                var(--fullscreen-accent) 240deg,
                #ffffff 280deg,
                var(--fullscreen-accent) 320deg,
                var(--fullscreen-accent) 360deg
            )
            border-box;
        animation: fullscreenBorderSpin 1.6s linear infinite;
    }

    @keyframes fullscreenBorderSpin {
        to {
            --fullscreen-border-angle: 360deg;
        }
    }

    .fullscreen-card img {
        width: min(82vmin, 680px);
        height: min(82vmin, 680px);
        max-width: 100%;
        max-height: calc(100% - clamp(4.5rem, 12vmin, 8rem));
        object-fit: contain;
        pointer-events: none;
        margin-bottom: clamp(1rem, 4vmin, 2.5rem);
        flex-shrink: 0;
        border-radius: clamp(18px, 3vmin, 30px);
    }

    .fullscreen-card img.rounded {
        object-fit: cover;
        box-shadow: 0 8px 24px rgba(0, 0, 0, 0.25);
    }

    .fullscreen-card-name {
        position: absolute;
        bottom: clamp(1rem, 4vmin, 2.5rem);
        width: 90%;
        color: #667eea;
        font-size: clamp(2rem, 7vmin, 5rem);
        font-weight: bold;
        line-height: 1.05;
        text-align: center;
        text-shadow: 2px 2px 4px rgba(0, 0, 0, 0.1);
        pointer-events: none;
    }

    .fullscreen-exit {
        position: absolute;
        right: calc(1.25rem + env(safe-area-inset-right));
        bottom: calc(1.25rem + env(safe-area-inset-bottom));
        z-index: 2;
        display: flex;
        align-items: center;
        gap: 0.65rem;
    }

    .fullscreen-exit-hint {
        max-width: 65vw;
        padding: 0.65rem 0.85rem;
        border-radius: 999px;
        background: rgba(15, 23, 42, 0.92);
        color: white;
        font-size: 0.9rem;
        font-weight: 700;
        line-height: 1.1;
        text-align: center;
        box-shadow: 0 6px 18px rgba(0, 0, 0, 0.3);
        animation: hintIn 0.18s ease-out;
    }

    .fullscreen-exit-button {
        width: 60px;
        height: 60px;
        flex-shrink: 0;
        border: none;
        border-radius: 50%;
        background: rgba(255, 255, 255, 0.96);
        color: #667eea;
        display: flex;
        align-items: center;
        justify-content: center;
        cursor: pointer;
        box-shadow: 0 6px 20px rgba(0, 0, 0, 0.35);
        transition:
            transform 0.18s ease,
            background 0.18s ease,
            color 0.18s ease;
        -webkit-tap-highlight-color: transparent;
    }

    .fullscreen-exit-button:active {
        transform: scale(0.92);
    }

    .fullscreen-exit-button.armed {
        background: #ef4444;
        color: white;
        animation: exitArmedPulse 1s ease-in-out infinite;
    }

    @keyframes exitArmedPulse {
        50% {
            box-shadow:
                0 6px 20px rgba(0, 0, 0, 0.35),
                0 0 0 9px rgba(239, 68, 68, 0.28);
        }
    }

    @keyframes hintIn {
        from {
            opacity: 0;
            transform: translateX(8px);
        }
        to {
            opacity: 1;
            transform: translateX(0);
        }
    }

    @media (prefers-reduced-motion: reduce) {
        .fullscreen-card.playing,
        .fullscreen-exit-button.armed {
            animation: none;
        }
    }
</style>