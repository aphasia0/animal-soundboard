<script>
    import { createEventDispatcher, onMount, onDestroy } from "svelte";
    import {
        createAiCard,
        fetchAiCardStatus,
        fetchCardQuota,
        isCardGenerationConfigured,
        newCardRequestId,
    } from "./cardGenerationApi.js";

    const dispatch = createEventDispatcher();

    export let categoryId;
    export let categoryName = "";

    const POLL_MS = 3000;
    const MAX_PROMPT = 450;

    let name = "";
    let prompt = "";
    let requestId = newCardRequestId();
    let phase = "idle"; // idle | submitting | pending | running | succeeded | failed
    let error = "";
    let quota = null;
    let quotaError = "";
    let pollTimer = null;
    let pollFailures = 0;
    let jobKnownFailed = false;
    let destroyed = false;

    $: busy = ["submitting", "pending", "running"].includes(phase);
    $: canSubmit =
        !busy &&
        phase !== "succeeded" &&
        name.trim().length > 0 &&
        prompt.trim().length > 0 &&
        quota?.remaining !== 0;

    onMount(async () => {
        if (!isCardGenerationConfigured()) {
            quotaError = "Creazione AI non configurata in questo ambiente.";
            return;
        }
        try {
            quota = await fetchCardQuota();
        } catch (err) {
            // Il submit resta possibile: il server resta comunque autorevole.
            quotaError = err.message;
        }
    });

    onDestroy(() => {
        destroyed = true;
        if (pollTimer) clearTimeout(pollTimer);
    });

    function close() {
        if (pollTimer) clearTimeout(pollTimer);
        dispatch("close");
    }

    function statusLabel() {
        if (phase === "submitting") return "Invio della richiesta…";
        if (phase === "pending") return "In coda…";
        if (phase === "running") return "Creazione di immagine ed effetto sonoro…";
        return "";
    }

    function applyFailure(message, { reachedServer = true } = {}) {
        phase = "failed";
        error = message || "Generazione non riuscita.";
        jobKnownFailed = reachedServer;
    }

    async function handleSubmit() {
        if (!canSubmit) return;
        error = "";
        pollFailures = 0;

        // Un job fallito non va rieseguito con la stessa chiave: la nuova
        // richiesta è un nuovo tentativo e consuma un nuovo slot.
        if (jobKnownFailed) {
            requestId = newCardRequestId();
            jobKnownFailed = false;
        }

        phase = "submitting";
        try {
            const result = await createAiCard({
                name: name.trim(),
                prompt: prompt.trim(),
                categoryId,
                requestId,
            });
            if (destroyed) return;

            if (result.quota) quota = result.quota;

            if (result.status === "succeeded") {
                if (result.cardId) {
                    phase = "succeeded";
                    dispatch("created", {
                        cardId: result.cardId,
                        categoryId,
                        requestId,
                    });
                } else {
                    applyFailure(
                        "Card creata, ma non riesco ad aprirla. Ricarica la categoria.",
                    );
                }
                return;
            }
            if (result.status === "failed") {
                applyFailure(result.error);
                return;
            }

            phase = result.status === "running" ? "running" : "pending";
            pollTimer = setTimeout(pollStatus, POLL_MS);
        } catch (err) {
            if (destroyed) return;
            if (err.payload?.limit !== undefined) {
                quota = { ...quota, ...err.payload };
            }
            // 409 = chiave già usata/scaduta: il prossimo tentativo deve
            // partire con un nuovo requestId.
            if (err.status === 409) {
                requestId = newCardRequestId();
            }
            applyFailure(err.message, { reachedServer: false });
        }
    }

    async function pollStatus() {
        if (destroyed) return;
        try {
            const result = await fetchAiCardStatus(requestId);
            if (destroyed) return;
            pollFailures = 0;
            if (result.quota) quota = result.quota;

            if (result.status === "succeeded") {
                if (result.cardId) {
                    phase = "succeeded";
                    dispatch("created", {
                        cardId: result.cardId,
                        categoryId,
                        requestId,
                    });
                } else {
                    applyFailure(
                        "Card creata, ma non riesco ad aprirla. Ricarica la categoria.",
                    );
                }
                return;
            }
            if (result.status === "failed") {
                applyFailure(result.error);
                return;
            }

            phase = result.status === "running" ? "running" : "pending";
            pollTimer = setTimeout(pollStatus, POLL_MS);
        } catch (err) {
            if (destroyed) return;
            pollFailures += 1;
            // Un 401/404 non si risolve insistendo; per errori di rete
            // concediamo qualche tentativo prima di mostrare l'errore.
            if (err.status === 401 || err.status === 404 || pollFailures >= 5) {
                applyFailure(err.message, { reachedServer: true });
                return;
            }
            pollTimer = setTimeout(pollStatus, POLL_MS);
        }
    }
</script>

<!-- svelte-ignore a11y-click-events-have-key-events -->
<!-- svelte-ignore a11y_no_static_element_interactions -->
<div class="overlay" on:click|self={close}>
    <div class="modal" role="dialog" aria-modal="true" aria-labelledby="ai-card-title">
        <button class="close-btn" on:click={close} aria-label="Chiudi">✕</button>
        <h2 id="ai-card-title">✨ Crea con AI</h2>
        <p class="category">Categoria: <strong>{categoryName}</strong></p>
        <p class="intro">
            Il nome viene letto ad alta voce. Il prompt guida l'immagine e
            l'effetto sonoro da 5 secondi.
        </p>

        {#if quota}
            <div class="quota" class:empty={quota.remaining === 0}>
                {#if quota.remaining > 0}
                    Ti restano <strong>{quota.remaining}</strong> card oggi
                    (limite {quota.limit}).
                {:else}
                    Hai raggiunto il limite di {quota.limit} card per oggi.
                {/if}
            </div>
        {:else if quotaError}
            <div class="quota-warning">{quotaError}</div>
        {/if}

        <label class="field">
            <span>Nome card</span>
            <input
                type="text"
                placeholder="Es. Drago"
                bind:value={name}
                maxlength="60"
                disabled={busy}
                autocomplete="off"
            />
        </label>

        <label class="field">
            <span>Prompt</span>
            <textarea
                placeholder="Es. Un piccolo drago verde che sputa una fiammella, stile illustrazione per bambini"
                bind:value={prompt}
                maxlength={MAX_PROMPT}
                rows="4"
                disabled={busy}
            ></textarea>
            <span class="counter">{prompt.length}/{MAX_PROMPT}</span>
        </label>

        {#if busy}
            <div class="status" role="status" aria-live="polite">
                <span class="spinner" aria-hidden="true"></span>
                <span>{statusLabel()}</span>
                <small>Può richiedere 30–90 secondi. Puoi anche chiudere.</small>
            </div>
        {/if}

        {#if error}
            <div class="error" role="alert">{error}</div>
        {/if}

        <button class="submit-btn" on:click={handleSubmit} disabled={!canSubmit}>
            {#if phase === "submitting"}
                Invio…
            {:else if phase === "pending"}
                In coda…
            {:else if phase === "running"}
                Generazione…
            {:else if phase === "failed"}
                Riprova
            {:else}
                Crea card
            {/if}
        </button>
    </div>
</div>

<style>
    .overlay {
        position: fixed;
        inset: 0;
        background: rgba(0, 0, 0, 0.6);
        display: flex;
        align-items: center;
        justify-content: center;
        z-index: 1000;
        backdrop-filter: blur(4px);
        padding: max(1rem, env(safe-area-inset-top))
            max(1rem, env(safe-area-inset-right))
            max(1rem, env(safe-area-inset-bottom))
            max(1rem, env(safe-area-inset-left));
        overflow-y: auto;
        overscroll-behavior: contain;
    }
    .modal {
        background: white;
        border-radius: 24px;
        padding: 2rem;
        width: 92%;
        max-width: 480px;
        max-height: 100%;
        overflow-y: auto;
        overscroll-behavior: contain;
        position: relative;
        box-shadow: 0 20px 60px rgba(0, 0, 0, 0.3);
    }
    .close-btn {
        position: absolute;
        top: 1rem;
        right: 1rem;
        background: none;
        border: none;
        font-size: 1.5rem;
        cursor: pointer;
        color: #999;
        padding: 0.25rem;
        line-height: 1;
    }
    .close-btn:hover {
        color: #333;
    }
    h2 {
        color: #667eea;
        font-size: 1.6rem;
        margin: 0 0 0.5rem;
        text-align: center;
    }
    .category {
        text-align: center;
        color: #555;
        margin: 0 0 0.75rem;
    }
    .intro {
        color: #666;
        font-size: 0.92rem;
        line-height: 1.4;
        margin: 0 0 1rem;
    }
    .quota,
    .quota-warning {
        border-radius: 10px;
        padding: 0.65rem 0.8rem;
        margin-bottom: 1rem;
        font-size: 0.9rem;
    }
    .quota {
        background: #eef2ff;
        color: #4338ca;
    }
    .quota.empty {
        background: #fef2f2;
        color: #b91c1c;
    }
    .quota-warning {
        background: #fff7ed;
        color: #9a3412;
    }
    .field {
        display: block;
        position: relative;
        margin-bottom: 1rem;
    }
    .field > span:first-child {
        display: block;
        color: #555;
        font-size: 0.9rem;
        font-weight: 600;
        margin-bottom: 0.4rem;
    }
    input,
    textarea {
        width: 100%;
        box-sizing: border-box;
        padding: 0.85rem 1rem;
        border: 2px solid #e0e0e0;
        border-radius: 12px;
        font: inherit;
        outline: none;
        transition: border-color 0.2s;
        resize: vertical;
    }
    input:focus,
    textarea:focus {
        border-color: #667eea;
    }
    input:disabled,
    textarea:disabled {
        opacity: 0.65;
        background: #f8fafc;
    }
    .counter {
        position: absolute;
        right: 0.6rem;
        bottom: 0.45rem;
        color: #94a3b8;
        font-size: 0.75rem;
        pointer-events: none;
    }
    .status {
        display: flex;
        flex-direction: column;
        align-items: center;
        gap: 0.45rem;
        color: #4f46e5;
        text-align: center;
        margin: 0.5rem 0 1rem;
        font-weight: 600;
    }
    .status small {
        color: #64748b;
        font-weight: 400;
    }
    .spinner {
        width: 28px;
        height: 28px;
        border: 3px solid #c7d2fe;
        border-top-color: #667eea;
        border-radius: 50%;
        animation: spin 0.8s linear infinite;
    }
    @keyframes spin {
        to {
            transform: rotate(360deg);
        }
    }
    .error {
        color: #b91c1c;
        font-size: 0.9rem;
        text-align: center;
        padding: 0.65rem;
        background: #fef2f2;
        border-radius: 10px;
        margin-bottom: 1rem;
    }
    .submit-btn {
        width: 100%;
        background: linear-gradient(135deg, #667eea 0%, #764ba2 100%);
        color: white;
        border: none;
        border-radius: 12px;
        padding: 1rem;
        font-size: 1.05rem;
        font-weight: bold;
        cursor: pointer;
        transition: all 0.2s;
    }
    .submit-btn:hover:not(:disabled) {
        transform: translateY(-2px);
        box-shadow: 0 6px 20px rgba(102, 126, 234, 0.4);
    }
    .submit-btn:disabled {
        opacity: 0.6;
        cursor: not-allowed;
    }
</style>