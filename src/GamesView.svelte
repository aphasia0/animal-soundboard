<script>
  import { createEventDispatcher } from 'svelte';
  import { triggerVibration } from './audioUtils.js';
  import { tap } from './tapAction.js';
  import { fly } from 'svelte/transition';
  import TouchTheBox from './TouchTheBox.svelte';
  import MuoviLaScatola from './MuoviLaScatola.svelte';

  const dispatch = createEventDispatcher();

  let currentGame = null;

  const games = [
    {
      id: 'touchthebox',
      name: 'Tocca la Scatola',
      emoji: '📦',
      description: 'Tocca la scatola che si rimpicciolisce!'
    },
    {
      id: 'muovilascatola',
      name: 'Muovi la Scatola',
      emoji: '🏠',
      description: 'Trascina la scatola nella casetta!'
    }
  ];

  function selectGame(id) {
    triggerVibration(60);
    currentGame = id;
  }

  function goBack() {
    if (currentGame) {
      currentGame = null;
    } else {
      dispatch('back');
    }
  }
</script>

{#if currentGame === 'touchthebox'}
  <TouchTheBox on:back={goBack} />
{:else if currentGame === 'muovilascatola'}
  <MuoviLaScatola on:back={goBack} />
{:else}
  <main>
    <div class="games-view">
      <div class="top-nav">
        <button class="back-button" on:click={goBack} title="Indietro">
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round" width="24" height="24">
            <line x1="19" y1="12" x2="5" y2="12" />
            <polyline points="12 19 5 12 12 5" />
          </svg>
        </button>
      </div>

      <h3 class="title" in:fly={{ y: 30, duration: 500 }}>Giochi</h3>

      <div class="grid">
        {#each games as game, i}
          <button
            class="card"
            use:tap={() => selectGame(game.id)}
            in:fly={{ y: 50, duration: 600, delay: i * 100 }}
          >
            <div class="emoji">{game.emoji}</div>
            <div class="name">{game.name}</div>
            <div class="description">{game.description}</div>
          </button>
        {/each}
      </div>
    </div>
  </main>
{/if}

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

  .games-view {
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

  .top-nav {
    position: absolute;
    top: clamp(0.6rem, 1.8vh, 1rem);
    left: clamp(0.6rem, 2vw, 1rem);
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
  }

  .title {
    color: white;
    font-size: clamp(1.4rem, 3.6vh, 3rem);
    font-weight: bold;
    margin: 0 0 clamp(0.6rem, 2vh, 2rem);
    text-shadow: 2px 2px 8px rgba(0, 0, 0, 0.3);
    text-align: center;
    flex-shrink: 0;
  }

  .grid {
    flex: 1;
    min-height: 0;
    display: grid;
    grid-template-columns: repeat(2, minmax(0, 1fr));
    gap: clamp(0.6rem, 2vh, 2rem);
    max-width: none;
    width: 100%;
  }

  .card {
    background: linear-gradient(135deg, #ffffff 0%, #f0f0f0 100%);
    border: none;
    border-radius: clamp(16px, 2.8vh, 30px);
    padding: clamp(0.6rem, 2vh, 3rem) clamp(0.6rem, 1.5vw, 2rem);
    display: flex;
    flex-direction: column;
    align-items: center;
    justify-content: center;
    cursor: pointer;
    transition:
      transform 180ms cubic-bezier(0.2, 0.8, 0.2, 1),
      box-shadow 180ms cubic-bezier(0.2, 0.8, 0.2, 1);
    box-shadow: 0 10px 40px rgba(0, 0, 0, 0.2);
    min-height: 0;
    height: 100%;
    user-select: none;
    -webkit-user-select: none;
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

  .emoji {
    font-size: clamp(2.2rem, 9vh, 6rem);
    margin-bottom: clamp(0.2rem, 1vh, 1rem);
    line-height: 1;
  }

  .name {
    font-size: clamp(0.95rem, 2.8vh, 2rem);
    font-weight: bold;
    color: #667eea;
    margin-bottom: 0.2rem;
    text-align: center;
    line-height: 1.15;
  }

  .description {
    font-size: clamp(0.7rem, 1.6vh, 1.2rem);
    color: #666;
    text-align: center;
    line-height: 1.2;
  }

  @media (max-width: 640px) {
    .grid {
      grid-template-columns: minmax(0, 1fr);
    }
  }
</style>
