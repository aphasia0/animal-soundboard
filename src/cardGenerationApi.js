import { getSupabase } from "./supabaseClient.js";

const CARD_API_URL = __CARD_API_URL__;

export function isCardGenerationConfigured() {
    return Boolean(CARD_API_URL);
}

export function newCardRequestId() {
    if (typeof crypto !== "undefined" && crypto.randomUUID) {
        return crypto.randomUUID();
    }
    return `card-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
}

async function getAccessToken() {
    const supabase = getSupabase();
    if (!supabase) throw new Error("Supabase non configurato.");

    const {
        data: { session },
    } = await supabase.auth.getSession();
    if (!session?.access_token) {
        throw new Error("Devi accedere per creare una card con l'AI.");
    }
    return session.access_token;
}

async function callCardApi(action, payload = {}) {
    if (!CARD_API_URL) {
        throw new Error("Creazione AI non configurata in questo ambiente.");
    }

    const token = await getAccessToken();
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 20000);

    let response;
    try {
        response = await fetch(CARD_API_URL, {
            method: "POST",
            headers: {
                "Content-Type": "application/json",
                Authorization: `Bearer ${token}`,
            },
            body: JSON.stringify({ action, ...payload }),
            signal: controller.signal,
        });
    } catch (error) {
        if (error?.name === "AbortError") {
            throw new Error("Il server non risponde. Riprova tra poco.");
        }
        throw new Error("Impossibile contattare il server di generazione.");
    } finally {
        clearTimeout(timer);
    }

    let data = null;
    try {
        data = await response.json();
    } catch {
        data = null;
    }

    if (!response.ok) {
        const error = new Error(
            data?.error || `Richiesta non riuscita (${response.status}).`,
        );
        error.status = response.status;
        error.payload = data;
        throw error;
    }

    return data || {};
}

export async function fetchCardQuota() {
    return callCardApi("quota");
}

export async function createAiCard({ name, prompt, categoryId, requestId }) {
    return callCardApi("create", {
        name,
        prompt,
        categoryId,
        requestId,
    });
}

export async function fetchAiCardStatus(requestId) {
    return callCardApi("status", { requestId });
}