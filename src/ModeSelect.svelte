<script>
    import { createEventDispatcher } from "svelte";
    import { signOut } from "./authStore.js";
    import { triggerVibration } from "./audioUtils.js";
    import { tap } from "./tapAction.js";
    import { fade, fly, scale } from "svelte/transition";

    export let currentUser = null;
    let showUserMenu = false;
    const dispatch = createEventDispatcher();

    function selectMode(cardMode) {
        triggerVibration(60);
        dispatch("select", cardMode);
    }

    function handleLoginClick() {
        triggerVibration(40);
        if (currentUser) {
            showUserMenu = !showUserMenu;
        } else {
            dispatch("showAuth");
        }
    }

    function handleInfoClick() {
        triggerVibration(40);
        dispatch("openInfo");
    }

    async function handleLogout() {
        triggerVibration(80);
        await signOut();
        showUserMenu = false;
    }
</script>

<main>
    <div class="mode-select">
        <!-- Auth button -->
        <div class="auth-area">
            <button
                class="login-text auth-btn"
                on:click={handleInfoClick}
                title="Informazioni"
                data-tooltip="Informazioni"
            >
                Info
            </button>
            <button
                class="auth-btn"
                on:click={handleLoginClick}
                title={currentUser ? "Account" : "Accedi"}
                data-tooltip={currentUser ? "Account" : "Accedi"}
            >
                {#if currentUser}
                    <span class="user-avatar">👤</span>
                {:else}
                    <span class="login-text">Accedi</span>
                {/if}
            </button>

            {#if showUserMenu && currentUser}
                <div class="user-menu">
                    <div class="user-email">{currentUser.email}</div>
                    <button class="logout-btn" on:click={handleLogout}
                        >Esci</button
                    >
                </div>
            {/if}
        </div>

        <h3 class="title" in:scale={{ duration: 500, delay: 100 }}>Scegli Modalità</h3>

        <div class="grid">
            <button class="card enabled" use:tap={() => selectMode(1)} in:fly={{ y: 50, duration: 600, delay: 150 }}>
                <div class="icon-container">
                    <svg class="mode-icon" viewBox="0 0 60 80" fill="none">
                        <rect
                            x="4"
                            y="4"
                            width="52"
                            height="72"
                            rx="8"
                            fill="#667eea"
                            stroke="#5a6fd6"
                            stroke-width="3"
                        />
                    </svg>
                </div>
                <div class="name">Una Card</div>
                <div class="description">Modalità classica</div>
            </button>

            <button class="card enabled" use:tap={() => selectMode(2)} in:fly={{ y: 50, duration: 600, delay: 250 }}>
                <div class="icon-container">
                    <svg
                        class="mode-icon dual-icon"
                        viewBox="0 0 100 80"
                        fill="none"
                    >
                        <rect
                            x="4"
                            y="4"
                            width="42"
                            height="72"
                            rx="7"
                            fill="#667eea"
                            stroke="#5a6fd6"
                            stroke-width="3"
                        />
                        <rect
                            x="54"
                            y="4"
                            width="42"
                            height="72"
                            rx="7"
                            fill="#764ba2"
                            stroke="#6a3f96"
                            stroke-width="3"
                        />
                    </svg>
                </div>
                <div class="name">Due Card</div>
                <div class="description">Due card affiancate</div>
            </button>

            <button class="card enabled" use:tap={() => selectMode("stories")} in:fly={{ y: 50, duration: 600, delay: 350 }}>
                <div class="icon-container">
                    <div class="emoji-icon">🐺</div>
                </div>
                <div class="name">Cantastorie</div>
                <div class="description">Storie interattive</div>
            </button>

            <button class="card enabled" use:tap={() => selectMode("band")} in:fly={{ y: 50, duration: 600, delay: 450 }}>
                <div class="icon-container">
                    <div class="emoji-icon">🎺</div>
                </div>
                <div class="name">La Banda</div>
                <div class="description">Fai musica</div>
            </button>

            <button class="card enabled" use:tap={() => selectMode("quiz")} in:fly={{ y: 50, duration: 600, delay: 450 }}>
                <div class="icon-container">
                    <div class="emoji-icon">👂</div>
                </div>
                <div class="name">Ascolta e indovina</div>
                <div class="description">Due carte, un suono</div>
            </button>

            <button class="card enabled" use:tap={() => selectMode("calm")} in:fly={{ y: 50, duration: 600, delay: 550 }}>
                <div class="icon-container">
                    <div class="emoji-icon">🌙</div>
                </div>
                <div class="name">Calma</div>
                <div class="description">Rilassati</div>
            </button>

            <button class="card enabled" use:tap={() => selectMode("games")} in:fly={{ y: 50, duration: 600, delay: 650 }}>
                <div class="icon-container">
                    <div class="emoji-icon">🎮</div>
                </div>
                <div class="name">Giochi</div>
                <div class="description">Giochi semplici</div>
            </button>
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
        background: #667eea;
        padding: env(safe-area-inset-top) env(safe-area-inset-right) env(safe-area-inset-bottom) env(safe-area-inset-left);
    }

    .mode-select {
        flex: 1;
        min-height: 0;
        width: 100%;
        display: flex;
        flex-direction: column;
        align-items: stretch;
        padding: clamp(0.5rem, 1.6vh, 1.5rem) clamp(0.6rem, 2vw, 2rem);
        box-sizing: border-box;
        position: relative;
    }

    .card.enabled {
        background: linear-gradient(135deg, #ffffff 0%, #f0f0f0 100%);
    }

    .title {
        color: white;
        font-size: clamp(1.1rem, 3.2vh, 2.4rem);
        font-weight: bold;
        margin: 0 0 clamp(0.35rem, 1.4vh, 1.2rem);
        text-shadow: 2px 2px 8px rgba(0, 0, 0, 0.3);
        text-align: center;
        flex-shrink: 0;
    }

    /* ── Auth Button ─────────────────────────────── */
    .auth-area {
        position: relative;
        align-self: flex-end;
        z-index: 100;
        display: flex;
        flex-shrink: 0;
        gap: 0.5rem;
        margin-bottom: clamp(0.2rem, 0.8vh, 0.6rem);
    }
    .auth-btn {
        background: rgba(255, 255, 255, 0.9);
        border: none;
        border-radius: 15px;
        height: clamp(2.2rem, 5vh, 3.2rem);
        padding: 0 clamp(0.8rem, 1.8vw, 1.5rem);
        display: flex;
        align-items: center;
        justify-content: center;
        color: #667eea;
        cursor: pointer;
        box-shadow: 0 4px 12px rgba(0, 0, 0, 0.2);
        transition: all 0.2s;
        font-weight: bold;
    }
    .auth-btn:hover {
        background: white;
        transform: translateY(-2px);
        box-shadow: 0 6px 16px rgba(0, 0, 0, 0.3);
    }
    .user-avatar {
        font-size: 1.3rem;
    }
    .login-text {
        font-size: clamp(0.75rem, 1.5vh, 1rem);
    }
    .user-menu {
        position: absolute;
        top: 100%;
        right: 0;
        margin-top: 0.5rem;
        background: white;
        border-radius: 16px;
        padding: 1rem;
        min-width: 200px;
        box-shadow: 0 10px 40px rgba(0, 0, 0, 0.3);
    }
    .user-email {
        font-size: 0.85rem;
        color: #666;
        margin-bottom: 0.75rem;
        word-break: break-all;
    }
    .logout-btn {
        width: 100%;
        background: #ef4444;
        color: white;
        border: none;
        border-radius: 10px;
        padding: 0.6rem;
        font-size: 1rem;
        font-weight: bold;
        cursor: pointer;
        transition: all 0.2s;
    }
    .logout-btn:hover {
        background: #dc2626;
    }

    .grid {
        flex: 1;
        min-height: 0;
        display: grid;
        grid-template-columns: repeat(3, minmax(0, 1fr));
        grid-auto-rows: minmax(0, 1fr);
        gap: clamp(0.45rem, 1.4vh, 1.5rem);
        width: 100%;
        max-width: none;
    }

    /* La settima modalità resta centrata nella sua riga. */
    .grid > :nth-child(7) {
        grid-column: 2;
    }

    .card {
        height: 100%;
        min-height: 0;
        background: linear-gradient(135deg, #ffffff 0%, #f0f0f0 100%);
        border: none;
        border-radius: clamp(14px, 2.4vh, 30px);
        padding: clamp(0.4rem, 1.6vh, 1.8rem) clamp(0.4rem, 1vw, 1.2rem);
        display: flex;
        flex-direction: column;
        align-items: center;
        justify-content: center;
        cursor: pointer;
        transition:
            transform 180ms cubic-bezier(0.2, 0.8, 0.2, 1),
            box-shadow 180ms cubic-bezier(0.2, 0.8, 0.2, 1);
        box-shadow: 0 10px 40px rgba(0, 0, 0, 0.2);
        position: relative;
        user-select: none;
        -webkit-user-select: none;
        overflow: hidden;
    }

    .card:global(.tap-pressed) {
        transform: scale(0.97);
        transition-duration: 90ms;
    }

    @media (hover: hover) and (pointer: fine) {
        .card:hover {
            transform: translateY(-8px) scale(1.02);
            box-shadow: 0 20px 60px rgba(0, 0, 0, 0.3);
        }
    }

    .card:active {
        transform: translateY(1px) scale(0.985);
        box-shadow: 0 5px 18px rgba(0, 0, 0, 0.2);
        transition-duration: 90ms;
    }

    .icon-container {
        display: flex;
        align-items: center;
        justify-content: center;
        height: clamp(2.4rem, 8.5vh, 6rem);
        margin-bottom: clamp(0.2rem, 0.8vh, 0.8rem);
        flex-shrink: 0;
    }

    .mode-icon {
        width: clamp(1.9rem, 5vh, 4.2rem);
        height: clamp(2.6rem, 7vh, 5.7rem);
    }

    .mode-icon.dual-icon {
        width: clamp(3rem, 8vh, 6.5rem);
    }

    .emoji-icon {
        font-size: clamp(1.9rem, 6.5vh, 4.6rem);
        line-height: 1;
    }

    .name {
        font-size: clamp(0.85rem, 2.1vh, 1.6rem);
        font-weight: bold;
        color: #667eea;
        margin-bottom: 0.15rem;
        text-align: center;
        line-height: 1.15;
    }

    .description {
        font-size: clamp(0.68rem, 1.45vh, 1rem);
        color: #666;
        text-align: center;
        line-height: 1.2;
    }

    @media (max-width: 820px) {
        .grid {
            grid-template-columns: repeat(2, minmax(0, 1fr));
        }

        .grid > :nth-child(7) {
            grid-column: 1 / -1;
            justify-self: center;
            width: calc(50% - 0.3rem);
        }
    }

    /* Telefono in orizzontale e altre viste basse: due righe da quattro. */
    @media (max-height: 560px) and (orientation: landscape) {
        .grid {
            grid-template-columns: repeat(4, minmax(0, 1fr));
        }

        .grid > :nth-child(7) {
            grid-column: auto;
            width: 100%;
            justify-self: stretch;
        }

        .title {
            font-size: 1.2rem;
            margin-bottom: 0.3rem;
        }

        .icon-container {
            height: 2.4rem;
            margin-bottom: 0.1rem;
        }

        .emoji-icon {
            font-size: 1.8rem;
        }

        .card {
            padding: 0.3rem;
            border-radius: 14px;
        }
    }
</style>
