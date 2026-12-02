/**
 * Bot personalities, moods and chatter. A personality is fixed for the match and shapes how a bot plays both
 * roles; its mood (-1 rattled … +1 cocky) drifts with what happens to it and nudges those choices further.
 * Lines are short, rate-limited, and only ever attached to the bot's own seat, so the normal visibility rules
 * decide who can see them: police never see a line from a thief they couldn't already see.
 */
export type PersonaKind = 'nervy' | 'steady' | 'showoff' | 'trickster';
export type Traits = {
    label: string;
    /** Thief: use smoke when an officer gets this close. */ smokeAt: number;
    /** Thief: seconds between decoys while fleeing. */ decoyEvery: number;
    /** Thief: chance of choosing tasks over hiding. */ tasky: number;
    /** Thief: move on after whistling even with police around. */ restless: boolean;
    /** Police: seconds before firing at a thief they spot. */ react: number;
    /** Police: chance of taking a guess at a prop near a sound. */ guess: number;
    /** Police: only guess while the blaster is cooler than this. */ guessHeat: number;
    /** Police: chance of using the stun when props cluster. */ stun: number;
    /** Police: heads for the exit once it opens. */ guards: boolean;
    /** Seconds between lines, at least. */ chat: number;
};
export const PERSONAS: Record<PersonaKind, Traits> = {
    nervy: { label: 'Nervy', smokeAt: 340, decoyEvery: 9, tasky: 0.3, restless: true, react: 0.3, guess: 0.75, guessHeat: 0.45, stun: 0.6, guards: false, chat: 7 },
    steady: { label: 'Steady', smokeAt: 170, decoyEvery: 20, tasky: 0.4, restless: false, react: 0.65, guess: 0.3, guessHeat: 0.2, stun: 0.8, guards: false, chat: 14 },
    showoff: { label: 'Show-off', smokeAt: 220, decoyEvery: 12, tasky: 0.9, restless: false, react: 0.45, guess: 0.65, guessHeat: 0.35, stun: 0.4, guards: false, chat: 8 },
    trickster: { label: 'Trickster', smokeAt: 260, decoyEvery: 6, tasky: 0.5, restless: true, react: 0.5, guess: 0.45, guessHeat: 0.3, stun: 0.5, guards: true, chat: 10 },
};
export const PERSONA_KINDS = Object.keys(PERSONAS) as PersonaKind[];
export const pickPersona = (random: () => number): PersonaKind => PERSONA_KINDS[Math.floor(random() * PERSONA_KINDS.length)];

export type Feeling = 'start' | 'hide' | 'whistle' | 'nearMiss' | 'stunned' | 'mateCaught' | 'task' | 'exit' | 'escape' | 'hear' | 'miss' | 'overheat' | 'capture' | 'clue' | 'escaped';
/** How each event moves the mood, and how likely a bot is to say something about it. */
export const FEEL: Record<Feeling, { mood: number; speak: number }> = {
    start: { mood: 0, speak: 0.5 }, hide: { mood: 0.1, speak: 0.35 }, whistle: { mood: -0.1, speak: 0.4 }, nearMiss: { mood: -0.4, speak: 0.8 },
    stunned: { mood: -0.5, speak: 0.9 }, mateCaught: { mood: -0.35, speak: 0.6 }, task: { mood: 0.35, speak: 0.7 }, exit: { mood: 0.4, speak: 0.8 },
    escape: { mood: 0.5, speak: 1 }, hear: { mood: 0.05, speak: 0.25 }, miss: { mood: -0.2, speak: 0.5 }, overheat: { mood: -0.4, speak: 0.9 },
    capture: { mood: 0.5, speak: 1 }, clue: { mood: -0.15, speak: 0.4 }, escaped: { mood: -0.3, speak: 0.6 },
};
const L: Record<PersonaKind, Partial<Record<Feeling, string[]>>> = {
    nervy: {
        start: ['Okay. Okay okay okay.', 'Why is it so dark?'], hide: ['Be a plant. Be a plant.', 'Nobody look at me.'], whistle: ['Was that me?!', 'Oh no.'],
        nearMiss: ['AAAH!', 'That nearly got me!'], stunned: ['Can’t… move…', 'Mummy?'], mateCaught: ['They got {name}!', 'Not {name}!'], task: ['Done! Done! Go!', 'I did a crime!'],
        exit: ['Door’s open! RUN!'], escape: ['Never again. Ever.'], hear: ['W-what was that?', 'Did something squeak?'], miss: ['Sorry, plant!', 'Oops. Wrong one.'],
        overheat: ['Ow ow ow, hot!'], capture: ['I… I got one!'], clue: ['Something’s going on…'], escaped: ['They’re getting away!'],
    },
    steady: {
        start: ['Positions.', 'Quietly now.'], hide: ['Breathe slowly.', 'Still as stone.'], whistle: ['Hm.', 'Time to move.'], nearMiss: ['Close.', 'Keep calm.'],
        stunned: ['…annoying.'], mateCaught: ['We lost {name}.'], task: ['That’s one more.', 'Panel handled.'], exit: ['Exit’s open. Steady.'], escape: ['Clean.'],
        hear: ['North side, I think.', 'Noted.'], miss: ['Real one. Moving on.'], overheat: ['Cooling off.'], capture: ['Got one.', 'In custody.'], clue: ['Sweep that wing.'], escaped: ['One slipped out.'],
    },
    showoff: {
        start: ['Watch and learn.', 'Easy money.'], hide: ['Nobody suspects the bench.', 'Best disguise ever.'], whistle: ['Yoo-hoo!', 'Catch me if you can!'],
        nearMiss: ['Missed me!', 'Too slow!'], stunned: ['Rude!'], mateCaught: ['Rookie mistake, {name}.'], task: ['Another one!', 'Too easy.'], exit: ['Told you. Exit’s open!'],
        escape: ['Style points!'], hear: ['I can hear you!', 'Found you already.'], miss: ['That was a warning shot.'], overheat: ['Blaster’s too slow for me.'],
        capture: ['Gotcha!', 'Too easy!'], clue: ['Bold. I like it.'], escaped: ['Lucky.'],
    },
    trickster: {
        start: ['Let’s have some fun.', 'Heh heh.'], hide: ['Heh.', 'Look over there!'], whistle: ['That wasn’t me. Probably.'], nearMiss: ['Wrong statue!'],
        stunned: ['Tickles.'], mateCaught: ['Bye {name}!'], task: ['Label’s swapped. Heh.', 'They’ll never notice.'], exit: ['Shortcut’s open!'], escape: ['Ta-da!'],
        hear: ['Is that a decoy?', 'Squeaky bench, huh?'], miss: ['Fooled me.'], overheat: ['Smells like toast.'], capture: ['Peekaboo!'], clue: ['Someone’s busy.'], escaped: ['Sneaky!'],
    },
};
export function lineFor(kind: PersonaKind, feeling: Feeling, random: () => number, name = '') {
    const options = L[kind][feeling];
    return options?.length ? options[Math.floor(random() * options.length)].replace('{name}', name) : null;
}
