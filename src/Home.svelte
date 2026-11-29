<script>
    import { onMount } from "svelte";
    import { createEventDispatcher } from "svelte";
    import { user } from "./authStore.js";
    import { getSupabase } from "./supabaseClient.js";
    import { cachedQuery, dbCacheKeys, invalidateDbCache } from "./dbCache.js";

    import AddCategoryModal from "./AddCategoryModal.svelte";
    import { isModalOpen } from "./modalStore.js";
    import { triggerVibration } from "./audioUtils.js";
    import { tap } from "./tapAction.js";
    import { fade, fly, scale } from "svelte/transition";

    const dispatch = createEventDispatcher();

    // La home non scorre: le categorie si distribuiscono su pagine.
    const PAGE_SIZE = 6;
    let page = 0;

    let currentUser;
    let userCategories = [];

    // Categorie pubbliche caricate da Supabase (soundpad_public_categories).
    export let publicCategories = [];
    export let loadingPublic = false;
    export let publicError = null;
    // Categoria speciale "Casuale": anteprima di 4 card pescate dal mazzo
    // unico passato da App (pubbliche + card Supabase dell'utente).
    export let randomItems = [];
    let randomPreview = [];
    let previewPoolLength = -1;

    function refreshRandomPreview() {
        const pool = Array.isArray(randomItems) ? randomItems.slice() : [];
        for (let i = pool.length - 1; i > 0; i--) {
            const j = Math.floor(Math.random() * (i + 1));
            [pool[i], pool[j]] = [pool[j], pool[i]];
        }
        randomPreview = pool.slice(0, 4);
    }

    $: if (randomItems.length !== previewPoolLength) {
        previewPoolLength = randomItems.length;
        refreshRandomPreview();
    }

    $: entries = [
        ...publicCategories.map((category) => ({
            kind: "public",
            key: category.id,
            category,
        })),
        ...userCategories.map((category) => ({
            kind: "user",
            key: category.id,
            category,
        })),
        { kind: "add", key: "add" },
    ];

    $: pageCount = Math.max(1, Math.ceil(entries.length / PAGE_SIZE));
    $: if (page > pageCount - 1) page = pageCount - 1;
    $: pageEntries = entries.slice(page * PAGE_SIZE, page * PAGE_SIZE + PAGE_SIZE);

    function nextPage() {
        if (page >= pageCount - 1) return;
        triggerVibration(30);
        page += 1;
    }

    function prevPage() {
        if (page <= 0) return;
        triggerVibration(30);
        page -= 1;
    }

    // Category edit/delete state
    let showEditCatModal = false;
    let catToEdit = null;
    let showDeleteCatConfirm = false;
    let catToDelete = null;

    user.subscribe((v) => {
        currentUser = v;
        loadUserCategories();
    });

    function openEditCategory(cat, e) {
        e.stopPropagation();
        triggerVibration(40);
        catToEdit = cat;
        showEditCatModal = true;
        isModalOpen.set(true);
    }

    function openDeleteCategory(cat, e) {
        e.stopPropagation();
        triggerVibration(40);
        catToDelete = cat;
        showDeleteCatConfirm = true;
    }

    async function confirmDeleteCategory() {
        if (!catToDelete) return;
        triggerVibration(80);
        const supabase = getSupabase();
        await supabase
            .from("user_categories")
            .delete()
            .eq("id", catToDelete.id);
        showDeleteCatConfirm = false;
        catToDelete = null;
        invalidateDbCache();
        await loadUserCategories(true);
    }

    onMount(() => {
        loadUserCategories();
    });

    async function loadUserCategories(force = false) {
        if (!currentUser) {
            userCategories = [];
            return;
        }
        const supabase = getSupabase();
        if (!supabase) return;

        userCategories = await cachedQuery(
            dbCacheKeys.categories(currentUser.id),
            async () => {
                const { data } = await supabase
                    .from("user_categories")
                    .select("*, user_cards(count)")
                    .eq("user_id", currentUser.id)
                    .order("created_at");

                return (data || []).map((cat) => ({
                    id: cat.id,
                    name: cat.name,
                    emoji: cat.emoji,
                    cardCount: cat.user_cards?.[0]?.count || 0,
                }));
            },
            { force },
        );
    }

    function selectCategory(category) {
        triggerVibration(60);
        dispatch("select", { categoryId: category.id });
    }

    function selectRandom() {
        triggerVibration(60);
        dispatch("select", { categoryId: "random" });
    }

    function selectUserCategory(cat) {
        triggerVibration(60);
        dispatch("selectUserCategory", { category: cat });
    }

    function handleAddCategory() {
        triggerVibration(50);
        dispatch("addCategory");
    }

    function goBack() {
        triggerVibration(50);
        dispatch("back");
    }
</script>

<main>
    <div class="home">
        <div class="top-nav">
            <button
                class="back-button"
                on:click={goBack}
                title="Cambia categoria"
                data-tooltip="Cambia categoria"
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

        <h3 class="title" in:scale={{ duration: 500, delay: 100 }}>Sound Pad</h3>

        <button class="random-card" use:tap={selectRandom}>
            <div class="random-preview" aria-hidden="true">
                {#each Array(4) as _, i}
                    {#if randomPreview[i]?.image}
                        <img
                            class="random-thumb"
                            src={randomPreview[i].image}
                            alt=""
                            loading="lazy"
                        />
                    {:else}
                        <span class="random-thumb random-dice">🎲</span>
                    {/if}
                {/each}
            </div>
            <div class="random-text">
                <div class="random-name">All Together</div>
                <div class="random-description">
                    {#if randomItems.length > 0}
                        {randomItems.length} card · tutte insieme
                    {:else}
                        Pesca tra tutte le card
                    {/if}
                </div>
            </div>
        </button>

        {#if publicError}
            <div class="categories-status error">
                Impossibile caricare le categorie.
            </div>
        {:else if loadingPublic && publicCategories.length === 0}
            <div class="categories-status">Caricamento categorie…</div>
        {/if}

        <div class="grid">
            {#each pageEntries as entry (entry.key)}
                {#if entry.kind === "public"}
                    <button
                        class="card enabled"
                        use:tap={() => selectCategory(entry.category)}
                    >
                        <div class="emoji">{entry.category.emoji}</div>
                        <div class="name">{entry.category.name}</div>
                        <div class="description">
                            {entry.category.cardCount} card
                        </div>
                    </button>
                {:else if entry.kind === "user"}
                    <div
                        class="card enabled user-card"
                        role="button"
                        tabindex="0"
                        use:tap={() => selectUserCategory(entry.category)}
                        on:keydown={(e) => {
                            if (e.key === "Enter" || e.key === " ") {
                                e.preventDefault();
                                selectUserCategory(entry.category);
                            }
                        }}
                    >
                        <div class="cat-actions">
                            <button
                                class="cat-action-btn cat-edit-btn"
                                title="Modifica"
                                on:click={(e) => openEditCategory(entry.category, e)}
                            >
                                <svg
                                    viewBox="0 0 24 24"
                                    width="16"
                                    height="16"
                                    fill="none"
                                    stroke="currentColor"
                                    stroke-width="2.5"
                                    stroke-linecap="round"
                                    stroke-linejoin="round"
                                >
                                    <path
                                        d="M11 4H4a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h14a2 2 0 0 0 2-2v-7"
                                    />
                                    <path
                                        d="M18.5 2.5a2.121 2.121 0 0 1 3 3L12 15l-4 1 1-4 9.5-9.5z"
                                    />
                                </svg>
                            </button>
                            <button
                                class="cat-action-btn cat-delete-btn"
                                title="Elimina"
                                on:click={(e) => openDeleteCategory(entry.category, e)}
                            >
                                <svg
                                    viewBox="0 0 24 24"
                                    width="16"
                                    height="16"
                                    fill="none"
                                    stroke="currentColor"
                                    stroke-width="2.5"
                                    stroke-linecap="round"
                                    stroke-linejoin="round"
                                >
                                    <polyline points="3 6 5 6 21 6" />
                                    <path
                                        d="M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6m3 0V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2"
                                    />
                                    <line x1="10" y1="11" x2="10" y2="17" /><line
                                        x1="14"
                                        y1="11"
                                        x2="14"
                                        y2="17"
                                    />
                                </svg>
                            </button>
                        </div>
                        <div class="emoji">{entry.category.emoji}</div>
                        <div class="name">{entry.category.name}</div>
                        <div class="description">
                            {entry.category.cardCount} card
                        </div>
                    </div>
                {:else}
                    <button class="card add-card" use:tap={handleAddCategory}>
                        <div class="emoji">＋</div>
                        <div class="name">Aggiungi</div>
                        <div class="description">Nuova categoria</div>
                    </button>
                {/if}
            {/each}
        </div>

        {#if pageCount > 1}
            <div class="pager">
                <button
                    class="pager-button"
                    use:tap={prevPage}
                    disabled={page === 0}
                    aria-label="Pagina precedente"
                >
                    ◀
                </button>
                <span class="pager-label" aria-live="polite">{page + 1} / {pageCount}</span>
                <button
                    class="pager-button"
                    use:tap={nextPage}
                    disabled={page >= pageCount - 1}
                    aria-label="Pagina successiva"
                >
                    ▶
                </button>
            </div>
        {/if}
    </div>
</main>


<!-- Category delete confirmation -->
{#if showDeleteCatConfirm && catToDelete}
    <!-- svelte-ignore a11y-click-events-have-key-events -->
    <!-- svelte-ignore a11y_no_static_element_interactions -->
    <div
        class="cat-overlay"
        on:click|self={() => {
            showDeleteCatConfirm = false;
            catToDelete = null;
        }}
    >
        <div class="cat-modal">
            <h3>Elimina "{catToDelete.name}"?</h3>
            <p style="color:#666;font-size:0.9rem">
                Questa azione non può essere annullata.
            </p>
            <div class="cat-modal-actions">
                <button
                    class="cat-cancel-btn"
                    on:click={() => {
                        showDeleteCatConfirm = false;
                        catToDelete = null;
                    }}>Annulla</button
                >
                <button class="cat-confirm-btn" on:click={confirmDeleteCategory}
                    >Sì, elimina</button
                >
            </div>
        </div>
    </div>
{/if}

<!-- Category edit modal -->
{#if showEditCatModal && catToEdit}
    <AddCategoryModal
        editCategory={catToEdit}
        on:saved={async () => {
            showEditCatModal = false;
            isModalOpen.set(false);
            catToEdit = null;
            invalidateDbCache();
            await loadUserCategories(true);
        }}
        on:close={() => {
            showEditCatModal = false;
            isModalOpen.set(false);
            catToEdit = null;
        }}
    />
{/if}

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

    .home {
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

    /* ── Top Navigation ─────────────────────────────── */
    .top-nav {
        position: absolute;
        top: clamp(0.5rem, 1.6vh, 1.2rem);
        left: clamp(0.6rem, 2vw, 2rem);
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
        font-size: clamp(1.2rem, 3.3vh, 2.6rem);
        font-weight: bold;
        margin: 0 0 clamp(0.35rem, 1.1vh, 0.9rem);
        text-shadow: 2px 2px 8px rgba(0, 0, 0, 0.3);
        text-align: center;
        flex-shrink: 0;
    }

    /* ── Categoria speciale "Casuale", compatta ─────── */
    .random-card {
        flex-shrink: 0;
        display: flex;
        flex-direction: row;
        align-items: center;
        justify-content: center;
        gap: clamp(0.6rem, 2vw, 1.5rem);
        height: clamp(3.4rem, 9vh, 6.5rem);
        min-height: 0;
        margin-bottom: clamp(0.35rem, 1.2vh, 0.9rem);
        padding: clamp(0.3rem, 1vh, 0.8rem) clamp(0.6rem, 2vw, 1.5rem);
        background: linear-gradient(135deg, #ffffff 0%, #eef2ff 100%);
        border: 3px solid rgba(102, 126, 234, 0.35);
        border-radius: clamp(14px, 2.4vh, 26px);
        cursor: pointer;
        box-shadow: 0 8px 22px rgba(0, 0, 0, 0.18);
        transition: transform 180ms cubic-bezier(0.2, 0.8, 0.2, 1), box-shadow 180ms;
        overflow: hidden;
        user-select: none;
    }
    .random-card:global(.tap-pressed) {
        transform: scale(0.98);
    }
    .random-preview {
        display: flex;
        gap: clamp(0.25rem, 0.8vw, 0.55rem);
        height: 100%;
        flex-shrink: 0;
    }
    .random-thumb {
        height: 100%;
        aspect-ratio: 1;
        width: auto;
        object-fit: contain;
        background: white;
        border-radius: clamp(8px, 1.4vh, 14px);
        padding: 0.2rem;
        box-sizing: border-box;
        box-shadow: 0 3px 10px rgba(0, 0, 0, 0.08);
    }
    .random-dice {
        display: flex;
        align-items: center;
        justify-content: center;
        font-size: clamp(1.2rem, 3.4vh, 2rem);
    }
    .random-text {
        display: flex;
        flex-direction: column;
        align-items: flex-start;
        min-width: 0;
        flex: 1;
        overflow: hidden;
    }
    .random-name {
        font-size: clamp(0.95rem, 2.3vh, 1.6rem);
        font-weight: bold;
        color: #667eea;
        white-space: nowrap;
        max-width: 100%;
        overflow: hidden;
        text-overflow: ellipsis;
    }
    .random-description {
        font-size: clamp(0.68rem, 1.5vh, 0.95rem);
        color: #666;
        white-space: nowrap;
        max-width: 100%;
        overflow: hidden;
        text-overflow: ellipsis;
    }

    .grid {
        flex: 1;
        min-height: 0;
        display: grid;
        grid-template-columns: repeat(3, minmax(0, 1fr));
        grid-auto-rows: minmax(0, 1fr);
        gap: clamp(0.4rem, 1.4vh, 1.5rem);
        width: 100%;
        max-width: none;
    }

    .categories-status {
        flex-shrink: 0;
        color: rgba(255, 255, 255, 0.9);
        font-size: clamp(0.85rem, 1.8vh, 1.1rem);
        font-weight: 600;
        text-align: center;
        padding: 0.4rem 0;
    }
    .categories-status.error {
        color: #ffe4e6;
    }

    .card {
        height: 100%;
        min-height: 0;
        background: white;
        border: none;
        border-radius: clamp(14px, 2.6vh, 30px);
        padding: clamp(0.35rem, 1.4vh, 1.4rem) clamp(0.4rem, 1vw, 1.2rem);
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
    .card.enabled {
        background: linear-gradient(135deg, #ffffff 0%, #f0f0f0 100%);
    }
    @media (hover: hover) and (pointer: fine) {
        .card.enabled:hover {
            transform: translateY(-8px) scale(1.02);
            box-shadow: 0 20px 60px rgba(0, 0, 0, 0.3);
        }
    }
    .card:active {
        transform: translateY(1px) scale(0.985);
        box-shadow: 0 5px 18px rgba(0, 0, 0, 0.2);
        transition-duration: 90ms;
    }

    .user-card {
        border: 3px solid rgba(102, 126, 234, 0.3);
        cursor: pointer;
    }

    .emoji {
        font-size: clamp(1.8rem, 6.2vh, 4rem);
        margin-bottom: clamp(0.1rem, 0.6vh, 0.6rem);
        line-height: 1;
    }
    .name {
        font-size: clamp(0.8rem, 2.2vh, 1.5rem);
        font-weight: bold;
        color: #667eea;
        margin-bottom: 0.15rem;
        text-align: center;
        line-height: 1.15;
    }
    .description {
        font-size: clamp(0.66rem, 1.5vh, 1rem);
        color: #666;
        text-align: center;
        line-height: 1.2;
    }

    /* Category action buttons — top-right of user-card */
    .cat-actions {
        position: absolute;
        top: clamp(0.25rem, 0.8vh, 0.6rem);
        right: clamp(0.25rem, 0.8vw, 0.6rem);
        display: flex;
        gap: 0.25rem;
        z-index: 10;
    }
    .cat-action-btn {
        width: clamp(1.5rem, 3.6vh, 2.1rem);
        height: clamp(1.5rem, 3.6vh, 2.1rem);
        border-radius: 50%;
        border: none;
        display: flex;
        align-items: center;
        justify-content: center;
        cursor: pointer;
        opacity: 0.85;
        transition: opacity 0.15s, transform 0.15s;
        box-shadow: 0 2px 8px rgba(0, 0, 0, 0.18);
    }
    .cat-action-btn svg {
        width: 60%;
        height: 60%;
    }
    .cat-action-btn:hover,
    .cat-action-btn:active {
        opacity: 1;
        transform: scale(1.12);
    }
    .cat-edit-btn {
        background: #f59e0b;
        color: white;
    }
    .cat-delete-btn {
        background: #ef4444;
        color: white;
    }

    /* ── Paginazione ────────────────────────────────── */
    .pager {
        flex-shrink: 0;
        display: flex;
        align-items: center;
        justify-content: center;
        gap: clamp(0.7rem, 2vw, 1.2rem);
        padding-top: clamp(0.25rem, 0.9vh, 0.6rem);
    }
    .pager-button {
        width: clamp(2.4rem, 5.4vh, 3.2rem);
        height: clamp(2.4rem, 5.4vh, 3.2rem);
        border-radius: 50%;
        border: none;
        background: rgba(255, 255, 255, 0.9);
        color: #667eea;
        font-size: clamp(0.9rem, 2vh, 1.2rem);
        display: flex;
        align-items: center;
        justify-content: center;
        cursor: pointer;
        box-shadow: 0 4px 12px rgba(0, 0, 0, 0.2);
        transition: transform 0.15s, opacity 0.15s;
    }
    .pager-button:active {
        transform: scale(0.94);
    }
    .pager-button:disabled {
        opacity: 0.3;
        cursor: default;
    }
    .pager-label {
        color: white;
        font-weight: 700;
        font-size: clamp(0.8rem, 1.8vh, 1.05rem);
        min-width: 4.5ch;
        text-align: center;
        font-variant-numeric: tabular-nums;
    }

    .add-card {
        background: rgba(255, 255, 255, 0.15) !important;
        border: 3px dashed rgba(255, 255, 255, 0.5) !important;
        backdrop-filter: blur(4px);
    }
    @media (hover: hover) and (pointer: fine) {
        .add-card:hover {
            background: rgba(255, 255, 255, 0.25) !important;
            transform: translateY(-8px) scale(1.02);
            box-shadow: 0 20px 60px rgba(0, 0, 0, 0.3);
        }
    }
    .add-card .emoji {
        color: white;
    }
    .add-card .name {
        color: white !important;
    }
    .add-card .description {
        color: rgba(255, 255, 255, 0.8) !important;
    }

    @media (max-width: 820px) {
        .grid {
            grid-template-columns: repeat(2, minmax(0, 1fr));
        }

        .random-text {
            align-items: flex-start;
        }

        .random-description {
            white-space: normal;
            line-height: 1.15;
            display: -webkit-box;
            -webkit-line-clamp: 2;
            -webkit-box-orient: vertical;
        }
    }

    @media (max-width: 480px) {
        .random-preview {
            height: 72%;
        }

        .random-name {
            font-size: 0.88rem;
        }
    }

    @media (max-height: 560px) and (orientation: landscape) {
        .title {
            font-size: 1.2rem;
            margin-bottom: 0.25rem;
        }

        .random-card {
            height: 3rem;
            margin-bottom: 0.3rem;
            border-width: 2px;
        }

        .random-name {
            font-size: 1rem;
        }

        .random-description {
            font-size: 0.7rem;
        }

        .emoji {
            font-size: 1.6rem;
            margin-bottom: 0.1rem;
        }

        .name {
            font-size: 0.85rem;
        }

        .description {
            font-size: 0.7rem;
        }

        .pager-button {
            width: 2.3rem;
            height: 2.3rem;
        }
    }

    /* Category delete confirm modal */
    .cat-overlay {
        position: fixed;
        inset: 0;
        background: rgba(0, 0, 0, 0.55);
        display: flex;
        align-items: center;
        justify-content: center;
        z-index: 2000;
        backdrop-filter: blur(3px);
        padding: max(1rem, env(safe-area-inset-top)) max(1rem, env(safe-area-inset-right)) max(1rem, env(safe-area-inset-bottom)) max(1rem, env(safe-area-inset-left));
        overflow-y: auto;
        overscroll-behavior: contain;
    }
    .cat-modal {
        background: white;
        border-radius: 20px;
        padding: 2rem;
        width: 90%;
        max-width: 360px;
        max-height: 100%;
        overflow-y: auto;
        box-shadow: 0 20px 50px rgba(0, 0, 0, 0.3);
        text-align: center;
    }
    .cat-modal h3 {
        color: #1a1a1a;
        margin: 0 0 0.5rem;
        font-size: 1.2rem;
    }
    .cat-modal-actions {
        display: flex;
        gap: 0.75rem;
        margin-top: 1.25rem;
    }
    .cat-cancel-btn,
    .cat-confirm-btn {
        flex: 1;
        padding: 0.7rem;
        border: none;
        border-radius: 12px;
        font-size: 1rem;
        font-weight: bold;
        cursor: pointer;
        transition: all 0.15s;
    }
    .cat-cancel-btn {
        background: #f1f5f9;
        color: #475569;
    }
    .cat-confirm-btn {
        background: #ef4444;
        color: white;
    }
    .cat-confirm-btn:hover {
        background: #dc2626;
    }
</style>
