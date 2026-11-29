<script>
    import { createEventDispatcher } from "svelte";
    import { stories } from "./stories.js";
    import { triggerVibration } from "./audioUtils.js";
    import { tap } from "./tapAction.js";
    import { fade, fly, scale } from "svelte/transition";

    const dispatch = createEventDispatcher();

    function selectStory(story) {
        triggerVibration(60);
        dispatch("select", { story });
    }

    function goBack() {
        triggerVibration(40);
        dispatch("back");
    }
</script>

<main>
    <div class="story-select">
        <div class="top-bar">
            <button
                class="back-button"
                on:click={goBack}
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
        </div>

        <h3 class="title" in:scale={{ duration: 500, delay: 100 }}>🎭 Cantastorie</h3>

        <div class="grid">
            {#each stories as story, i}
                <button class="card" use:tap={() => selectStory(story)} in:fly={{ y: 50, duration: 600, delay: i * 150 }}>
                    <div class="image-container">
                        {#if story.chunks && story.chunks[0]}
                            <img
                                src={story.chunks[0].imagePortrait}
                                alt={story.name}
                                class="story-image"
                            />
                        {:else}
                            <div class="emoji-fallback">📖</div>
                        {/if}
                    </div>
                    <div class="card-info">
                        <div class="name">{story.name}</div>
                        <div class="description">
                            {story.chunks.length} capitoli
                        </div>
                    </div>
                </button>
            {/each}
        </div>
    </div>
</main>

<style>
    main {
        width: 100%;
        height: 100vh;
        height: 100dvh;
        overflow: hidden;
        display: flex;
        flex-direction: column;
        align-items: flex-start;
        justify-content: flex-start;
        background: #667eea;
        padding: env(safe-area-inset-top) env(safe-area-inset-right) env(safe-area-inset-bottom) env(safe-area-inset-left);
    }

    .story-select {
        width: 100%;
        flex: 1;
        min-height: 0;
        display: flex;
        flex-direction: column;
        align-items: center;
        justify-content: flex-start;
        padding: clamp(0.6rem, 2vh, 2rem) clamp(0.6rem, 2vw, 2rem);
        box-sizing: border-box;
        position: relative;
    }

    .top-bar {
        position: absolute;
        top: clamp(0.5rem, 1.6vh, 1rem);
        left: clamp(0.5rem, 2vw, 1rem);
        z-index: 100;
    }

    .back-button {
        background: rgba(255, 255, 255, 0.9);
        border: none;
        border-radius: 15px;
        width: clamp(2.4rem, 5.5vh, 3.2rem);
        height: clamp(2.4rem, 5.5vh, 3.2rem);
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
        box-shadow: 0 6px 16px rgba(0, 0, 0, 0.3);
    }

    .title {
        color: white;
        font-size: clamp(1.3rem, 3.4vh, 3rem);
        font-weight: bold;
        margin: 0 0 clamp(0.5rem, 1.8vh, 1.5rem);
        text-shadow: 2px 2px 8px rgba(0, 0, 0, 0.3);
        text-align: center;
        flex-shrink: 0;
    }

    .grid {
        flex: 1;
        min-height: 0;
        display: grid;
        grid-template-columns: repeat(2, minmax(0, 1fr));
        grid-auto-rows: minmax(0, 1fr);
        gap: clamp(0.5rem, 1.8vh, 2rem);
        max-width: none;
        width: 100%;
    }

    .card {
        background: white;
        border: none;
        border-radius: clamp(14px, 2.6vh, 24px);
        padding: 0;
        display: flex;
        flex-direction: column;
        align-items: stretch;
        justify-content: flex-start;
        cursor: pointer;
        transition:
            transform 180ms cubic-bezier(0.2, 0.8, 0.2, 1),
            box-shadow 180ms cubic-bezier(0.2, 0.8, 0.2, 1);
        box-shadow: 0 10px 30px rgba(0, 0, 0, 0.15);
        overflow: hidden;
        min-height: 0;
        height: 100%;
        user-select: none;
    }

    .card:global(.tap-pressed) {
        transform: scale(0.97);
        transition-duration: 90ms;
    }

    @media (hover: hover) and (pointer: fine) {
        .card:hover {
            transform: translateY(-8px) scale(1.015);
            box-shadow: 0 20px 40px rgba(0, 0, 0, 0.25);
        }
    }
    .card:active {
        transform: translateY(1px) scale(0.985);
        box-shadow: 0 5px 16px rgba(0, 0, 0, 0.16);
        transition-duration: 90ms;
    }

    .image-container {
        width: 100%;
        flex: 1;
        min-height: 0;
        background: #f0f0f0;
        position: relative;
        overflow: hidden;
    }

    .story-image {
        width: 100%;
        height: 100%;
        object-fit: cover;
        transition: transform 0.5s ease;
    }
    @media (hover: hover) and (pointer: fine) {
        .card:hover .story-image {
            transform: scale(1.06);
        }
    }

    .emoji-fallback {
        font-size: 3rem;
        display: flex;
        align-items: center;
        justify-content: center;
        height: 100%;
    }

    .card-info {
        flex-shrink: 0;
        padding: clamp(0.4rem, 1.4vh, 1.2rem);
        display: flex;
        flex-direction: column;
        align-items: center;
    }

    .name {
        font-size: clamp(0.9rem, 2.2vh, 1.5rem);
        font-weight: 700;
        color: #333;
        margin-bottom: 0.1rem;
        text-align: center;
        line-height: 1.15;
    }

    .description {
        font-size: clamp(0.68rem, 1.5vh, 0.95rem);
        color: #888;
        text-align: center;
    }

    @media (max-height: 560px) and (orientation: landscape) {
        .grid {
            grid-template-columns: repeat(4, minmax(0, 1fr));
            grid-auto-rows: minmax(0, 1fr);
        }

        .title {
            font-size: 1.2rem;
            margin-bottom: 0.25rem;
        }

        .name {
            font-size: 0.9rem;
        }
    }
</style>
