const reducedMotion = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
const revealItems = document.querySelectorAll('.reveal');

if ('IntersectionObserver' in window && !reducedMotion) {
  const observer = new IntersectionObserver((entries, activeObserver) => {
    entries.forEach((entry) => {
      if (entry.isIntersecting) {
        entry.target.classList.add('in-view');
        activeObserver.unobserve(entry.target);
      }
    });
  }, { threshold: 0.14, rootMargin: '0px 0px -36px 0px' });
  revealItems.forEach((item) => observer.observe(item));
} else {
  revealItems.forEach((item) => item.classList.add('in-view'));
}

const progress = document.querySelector('.scroll-progress');
let scrollQueued = false;
window.addEventListener('scroll', () => {
  if (scrollQueued) return;
  scrollQueued = true;
  window.requestAnimationFrame(() => {
    const scrollable = document.documentElement.scrollHeight - window.innerHeight;
    progress.style.width = `${scrollable > 0 ? (window.scrollY / scrollable) * 100 : 0}%`;
    scrollQueued = false;
  });
}, { passive: true });

const menuToggle = document.querySelector('.menu-toggle');
const nav = document.querySelector('.nav-links');
menuToggle.addEventListener('click', () => {
  const expanded = menuToggle.getAttribute('aria-expanded') === 'true';
  menuToggle.setAttribute('aria-expanded', String(!expanded));
  menuToggle.setAttribute('aria-label', expanded ? 'Open navigation' : 'Close navigation');
  nav.classList.toggle('open', !expanded);
});
nav.querySelectorAll('a').forEach((link) => link.addEventListener('click', () => {
  nav.classList.remove('open');
  menuToggle.setAttribute('aria-expanded', 'false');
  menuToggle.setAttribute('aria-label', 'Open navigation');
}));

const journeyStage = document.querySelector('.journey-stage');
if (journeyStage) {
  let journeyQueued = false;

  function updateJourney() {
    const scrollable = document.documentElement.scrollHeight - window.innerHeight;
    const progress = Math.max(0, Math.min(1, scrollable > 0 ? window.scrollY / scrollable : 0));
    const flow = progress * progress * (3 - 2 * progress);
    const mobile = window.matchMedia('(max-width: 760px)').matches;
    const verticalTravel = mobile ? 10 : 43;
    const artWidth = mobile ? 88 - 22 * flow : 52 - 5 * flow;
    const globeX = -72 * flow;
    const globeScale = 1.08 - 0.7 * flow;
    const globeOpacity = 1 - 0.74 * flow;
    const cardOpacity = 0.04 + 0.96 * flow;
    const cardScale = 0.54 + 0.4 * flow;
    const cardX = 20 * (1 - flow);
    const cardY = 60 * (1 - flow);
    const cardTurn = -9 * (1 - flow);
    const cardFlip = 25 * (1 - flow);

    journeyStage.style.setProperty('--story-progress', progress.toFixed(3));
    journeyStage.style.setProperty('--story-rotation', `${(progress * 160).toFixed(1)}deg`);
    journeyStage.style.setProperty('--journey-progress', progress.toFixed(3));
    journeyStage.style.setProperty('--journey-art-width', `${artWidth.toFixed(2)}%`);
    journeyStage.style.setProperty('--journey-art-y', `${(verticalTravel * flow).toFixed(2)}vh`);
    journeyStage.style.setProperty('--journey-art-opacity', (0.82 + 0.12 * flow).toFixed(3));
    journeyStage.style.setProperty('--globe-x', `${globeX.toFixed(1)}%`);
    journeyStage.style.setProperty('--globe-y', `${(-8 * flow).toFixed(1)}%`);
    journeyStage.style.setProperty('--globe-scale', globeScale.toFixed(3));
    journeyStage.style.setProperty('--globe-turn', `${(72 * flow).toFixed(1)}deg`);
    journeyStage.style.setProperty('--globe-opacity', globeOpacity.toFixed(3));
    journeyStage.style.setProperty('--card-x', `${cardX.toFixed(1)}%`);
    journeyStage.style.setProperty('--card-y', `${cardY.toFixed(1)}px`);
    journeyStage.style.setProperty('--card-turn', `${cardTurn.toFixed(1)}deg`);
    journeyStage.style.setProperty('--card-flip', `${cardFlip.toFixed(1)}deg`);
    journeyStage.style.setProperty('--card-scale', cardScale.toFixed(3));
    journeyStage.style.setProperty('--card-opacity', cardOpacity.toFixed(3));
    journeyStage.style.setProperty('--note-one-opacity', (0.24 + 0.34 * flow).toFixed(3));
    journeyStage.style.setProperty('--note-two-opacity', (0.12 + 0.4 * flow).toFixed(3));
    journeyStage.style.setProperty('--note-lift', `${(-12 * flow).toFixed(1)}px`);
  }

  function queueJourneyUpdate() {
    if (journeyQueued) return;
    journeyQueued = true;
    window.requestAnimationFrame(() => {
      updateJourney();
      journeyQueued = false;
    });
  }

  window.addEventListener('scroll', queueJourneyUpdate, { passive: true });
  window.addEventListener('resize', queueJourneyUpdate);
  updateJourney();
}

const card = document.querySelector('#call-card');
const stateLabel = document.querySelector('#call-state');
const timeLabel = document.querySelector('#call-time');
const demoButtons = document.querySelectorAll('.demo-trigger');
const transcriptLines = [...document.querySelectorAll('.transcript-line')];
let demoTimer;
let activeUtterance;
let demoRunning = false;

function resetDemo() {
  clearInterval(demoTimer);
  demoRunning = false;
  card.classList.remove('is-speaking');
  stateLabel.textContent = 'READY WHEN THEY ARE';
  timeLabel.textContent = '00:00';
  transcriptLines.forEach((line) => line.classList.remove('active'));
  demoButtons.forEach((button) => {
    if (button.classList.contains('card-play')) {
      button.textContent = '▶';
      button.setAttribute('aria-label', 'Play sample call');
    } else {
      button.innerHTML = '<span class="play-icon" aria-hidden="true">▶</span> Hear a sample call';
    }
  });
}

function stopDemo() {
  if ('speechSynthesis' in window) window.speechSynthesis.cancel();
  if (activeUtterance) activeUtterance.onend = null;
  resetDemo();
}

function playDemo() {
  if (demoRunning) {
    stopDemo();
    return;
  }
  demoRunning = true;
  card.classList.add('is-speaking');
  stateLabel.textContent = 'SAMPLE CALL IN PROGRESS';
  demoButtons.forEach((button) => {
    if (button.classList.contains('card-play')) {
      button.textContent = 'Ⅱ';
      button.setAttribute('aria-label', 'Stop sample call');
    } else {
      button.innerHTML = '<span class="play-icon" aria-hidden="true">Ⅱ</span> Stop the sample';
    }
  });
  let elapsed = 0;
  demoTimer = window.setInterval(() => {
    elapsed += 1;
    timeLabel.textContent = `00:${String(elapsed).padStart(2, '0')}`;
    if (elapsed >= 20) stopDemo();
  }, 1000);

  const lines = [
    { index: 0, text: 'Thanks for calling Northstar Dental. How can I help?', name: 'Sona' },
    { index: 1, text: 'I would like to book a cleaning next week.', name: 'Jamie' },
    { index: 2, text: 'Absolutely. Is Tuesday or Thursday better for you?', name: 'Sona' },
  ];
  let cursor = 0;
  function speakNext() {
    if (!demoRunning || cursor >= lines.length) {
      if (demoRunning) {
        stateLabel.textContent = 'REQUEST UNDERSTOOD';
        window.setTimeout(() => { if (demoRunning) stopDemo(); }, 1300);
      }
      return;
    }
    transcriptLines.forEach((line) => line.classList.remove('active'));
    const current = lines[cursor++];
    transcriptLines[current.index].classList.add('active');
    if (!('speechSynthesis' in window)) {
      window.setTimeout(speakNext, 2200);
      return;
    }
    activeUtterance = new SpeechSynthesisUtterance(current.text);
    activeUtterance.rate = current.name === 'Sona' ? 0.96 : 1.02;
    activeUtterance.pitch = current.name === 'Sona' ? 1.04 : 1;
    const voices = window.speechSynthesis.getVoices();
    const englishVoice = voices.find((voice) => voice.lang.startsWith('en') && /Samantha|Ava|Zoe|Karen|Moira/i.test(voice.name));
    if (englishVoice) activeUtterance.voice = englishVoice;
    activeUtterance.onend = () => window.setTimeout(speakNext, 420);
    activeUtterance.onerror = () => window.setTimeout(speakNext, 1000);
    window.speechSynthesis.speak(activeUtterance);
  }
  speakNext();
}
demoButtons.forEach((button) => button.addEventListener('click', playDemo));
document.querySelector('#year').textContent = new Date().getFullYear();
