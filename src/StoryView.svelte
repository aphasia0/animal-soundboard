<script>
    import { createEventDispatcher, onMount, onDestroy } from "svelte";
    import { triggerVibration } from "./audioUtils.js";
    import { tap } from "./tapAction.js";
    import { fade, fly, scale } from "svelte/transition";

    export let story; // The story object

    const dispatch = createEventDispatcher();

    let currentIndex = 0;
    let currentChunk = story.chunks[0];
    let audioEl;
    let isPlaying = false;
    let showText = true;
    let themeMeta = null;
    let previousThemeColor = "";
    let previousHtmlBackground = "";
    let previousBodyBackground = "";
    let previousHtmlHeight = "";
    let previousBodyHeight = "";
    let standaloneHeightApplied = false;

    // We start at chunk 0, paused.
    $: currentChunk = story.chunks[currentIndex];

    onMount(() => {
        // La storia è full-bleed: anche la barra di stato iOS deve essere scura,
        // altrimenti sopra la foto compare una fascia blu.
        themeMeta = document.querySelector('meta[name="theme-color"]');
        previousThemeColor = themeMeta?.getAttribute("content") || "";
        themeMeta?.setAttribute("content", "#000000");
        previousHtmlBackground = document.documentElement.style.background;
        previousBodyBackground = document.body.style.background;
        document.documentElement.style.background = "#000000";
        document.body.style.background = "#000000";

        // Nelle web app iOS dalla Home il body resta alto come il viewport
        // "corto" (100dvh/height:100%) e, avendo overflow:hidden, taglia la
        // foto lasciando sotto una fascia nera. Portando html e body a 100lvh
        // (lo schermo intero, indicatore Home incluso) la storia torna
        // edge-to-edge. 100vh resta il fallback per i browser senza lvh.
        if (window.matchMedia("(display-mode: standalone)").matches) {
            previousHtmlHeight = document.documentElement.style.height;
            previousBodyHeight = document.body.style.height;
            document.documentElement.style.height = "100vh";
            document.documentElement.style.height = "100lvh";
            document.body.style.height = "100vh";
            document.body.style.height = "100lvh";
            standaloneHeightApplied = true;
        }

        // Preload all chunk images and audio for smooth transitions
        if (story && story.chunks) {
            story.chunks.forEach((chunk) => {
                if (chunk.sound) {
                    const audio = new Audio();
                    audio.src = chunk.sound; // browser eager-loads/caches the audio file
                }
                if (chunk.imagePortrait) {
                    const imgP = new Image();
                    imgP.src = chunk.imagePortrait;
                }
                if (chunk.imageLandscape) {
                    const imgL = new Image();
                    imgL.src = chunk.imageLandscape;
                }
            });
        }
    });

    onDestroy(() => {
        if (audioEl) {
            audioEl.pause();
            audioEl.currentTime = 0;
        }
        themeMeta?.setAttribute("content", previousThemeColor || "#667eea");
        document.documentElement.style.background = previousHtmlBackground;
        document.body.style.background = previousBodyBackground;
        if (standaloneHeightApplied) {
            document.documentElement.style.height = previousHtmlHeight;
            document.body.style.height = previousBodyHeight;
        }
    });

    function playCurrentChunk() {
        if (!audioEl) return;

        // If we are already playing this audio and just paused it, resume.
        if (audioEl.src.endsWith(currentChunk.sound)) {
            audioEl
                .play()
                .then(() => {
                    isPlaying = true;
                    showText = true;
                })
                .catch((e) => {
                    console.log("Play prevented:", e.message);
                });
            return;
        }

        // Otherwise load new audio and play
        audioEl.src = currentChunk.sound;
        audioEl
            .play()
            .then(() => {
                isPlaying = true;
                showText = true;
            })
            .catch((e) => {
                console.log("Play prevented:", e.message);
                isPlaying = false;
            });
    }

    function pauseCurrentChunk() {
        if (!audioEl) return;
        audioEl.pause();
        isPlaying = false;
    }

    function handleAudioEnded() {
        if (currentIndex < story.chunks.length - 1) {
            currentIndex++;
            showText = false; // Hide briefly before next chunk
            setTimeout(() => {
                playCurrentChunk();
            }, 300); // small delay between chunks
        } else {
            // End of story
            isPlaying = false;
        }
    }

    function goBack() {
        triggerVibration(40);
        dispatch("back");
    }

    // Toggle play/pause
    function handleClick() {
        // If end screen, don't do anything here
        if (currentIndex === story.chunks.length - 1 && !isPlaying && showText)
            return;

        triggerVibration(60);
        if (!isPlaying) {
            playCurrentChunk();
        } else {
            pauseCurrentChunk();
        }
    }

    function handleKeyDown(e) {
        // Ignore if user is typing in an input (though there are no inputs here currently)
        if (
            e.target.tagName === "INPUT" ||
            e.target.tagName === "TEXTAREA" ||
            e.target.isContentEditable
        )
            return;

        handleClick();
    }
</script>

<svelte:window on:keydown={handleKeyDown} />

<main>
    <!-- svelte-ignore a11y-click-events-have-key-events -->
    <!-- svelte-ignore a11y-no-static-element-interactions -->
    <div class="story-container" use:tap={handleClick}>
        <picture class="story-bg-container">
            <source
                media="(orientation: portrait)"
                srcset={currentChunk.imagePortrait}
            />
            <img class="story-bg" src={currentChunk.imageLandscape} alt="" />
        </picture>
        <button
            class="back-button"
            on:click|stopPropagation={goBack}
            title="Indietro"
            data-tooltip="Indietro"
        >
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

        {#if currentIndex === story.chunks.length - 1 && !isPlaying && showText}
            <div class="end-screen">
                <h1>Fine!</h1>
                <p>Spero ti sia piaciuta la storia di {story.name}</p>
                <button
                    class="restart-btn"
                    on:click|stopPropagation={() => {
                        currentIndex = 0;
                        showText = false;
                        playCurrentChunk();
                    }}>Riascolta</button
                >
            </div>
        {:else}
            <!-- svelte-ignore a11y-media-has-caption -->
            <audio bind:this={audioEl} on:ended={handleAudioEnded}></audio>

            {#if showText || isPlaying}
                <div class="text-overlay {isPlaying ? 'visible' : ''}">
                    <p>{currentChunk.text}</p>
                </div>
            {/if}
        {/if}
    </div>
</main>

<style>
    main {
        width: 100%;
        height: 100vh;
        height: 100dvh;
        background: #000;
        overflow: hidden;
    }

    @media (display-mode: standalone) {
        main {
            /* Nelle web app iOS dalla Home le unità dinamiche/piccole possono
               escludere la safe area inferiore, lasciando scoperta la fascia
               nera del body. In standalone non ci sono barre browser
               dinamiche: 100lvh copre lo schermo intero, indicatore Home
               incluso. 100vh resta il fallback per i browser senza lvh. */
            height: 100vh;
            height: 100lvh;
        }
    }

    .story-container {
        width: 100%;
        height: 100%;
        position: relative;
        display: flex;
        flex-direction: column;
        justify-content: flex-end;
        align-items: center;
        cursor: pointer;
    }

    .story-bg-container {
        position: absolute;
        inset: 0;
        width: 100%;
        height: 100%;
        z-index: 0;
    }

    .story-bg {
        width: 100%;
        height: 100%;
        object-fit: cover;
        object-position: center center;
        transition: opacity 0.5s ease-in-out;
    }

    .back-button {
        position: absolute;
        top: calc(1rem + env(safe-area-inset-top));
        left: calc(1rem + env(safe-area-inset-left));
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
        z-index: 100;
        transition: all 0.2s;
    }
    .back-button:hover {
        background: white;
        transform: translateY(-2px);
        box-shadow: 0 6px 16px rgba(0, 0, 0, 0.3);
    }

    .text-overlay {
        background: rgba(0, 0, 0, 0.65);
        color: white;
        padding: 2.5rem 3rem calc(2.5rem + env(safe-area-inset-bottom)) 3rem;
        width: 100%;
        text-align: center;
        backdrop-filter: blur(8px);
        box-sizing: border-box;
        margin: 0;
        z-index: 1;
        transform: translateY(100%);
        opacity: 0;
        transition:
            transform 0.6s cubic-bezier(0.2, 0.8, 0.2, 1),
            opacity 0.6s ease;
    }

    .text-overlay.visible {
        transform: translateY(0);
        opacity: 1;
    }

    .text-overlay p {
        margin: 0;
        font-size: 1.8rem;
        line-height: 1.4;
        font-weight: bold;
        text-shadow: 1px 1px 4px rgba(0, 0, 0, 0.5);
    }

    .end-screen {
        position: absolute;
        inset: 0;
        background: rgba(0, 0, 0, 0.85);
        color: white;
        display: flex;
        flex-direction: column;
        justify-content: center;
        align-items: center;
        z-index: 50;
    }
    .end-screen h1 {
        font-size: 5rem;
        margin-bottom: 1rem;
        color: #4ade80;
    }
    .end-screen p {
        font-size: 2rem;
        margin-bottom: 3rem;
    }
    .restart-btn {
        background: #667eea;
        color: white;
        border: none;
        border-radius: 20px;
        padding: 1rem 3rem;
        font-size: 1.5rem;
        font-weight: bold;
        cursor: pointer;
        box-shadow: 0 4px 15px rgba(102, 126, 234, 0.5);
    }

    @keyframes pulse {
        0% {
            transform: translate(-50%, -50%) scale(0.95);
        }
        50% {
            transform: translate(-50%, -50%) scale(1.05);
        }
        100% {
            transform: translate(-50%, -50%) scale(0.95);
        }
    }

    @media (max-width: 768px) {
        .text-overlay p {
            font-size: 1.3rem;
        }
        .text-overlay {
            padding: 1.5rem 1rem calc(1.5rem + env(safe-area-inset-bottom)) 1rem;
        }
    }
</style>
