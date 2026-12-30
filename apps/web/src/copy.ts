// Marketing and chrome copy, English and Hebrew (T-0048). Both languages are always in the page; the visitor's choice only hides one.
import type { Lang } from './legal.ts';

export type { Lang };

export const COPY = {
  en: {
    brand: 'Zuz',
    tagline: 'A US dollar account and a virtual card for the people a non-profit supports, funded by the non-profit. Zuz is the app for it.',
    support: 'Contact support',
    legal: 'Legal documents',
    legalIntro: 'The texts in force. Each page shows the version and the date it came into force.',
    version: 'Version',
    inForce: 'In force from',
    fingerprint: 'Text fingerprint (SHA-256)',
    supportTitle: 'Support',
    supportBody: 'Write to us and we will answer by email.',
    skip: 'Skip to the content',
    home: 'Home',
    langName: 'English',
    reqTitle: 'A request for money',
    reqGeneric: 'Someone has asked you for money. Join the app first, then open this same link in the app to see the request and decide.',
    reqAsks: 'asks you for',
    reqSomeone: 'Someone',
    reqNext: 'Join the app, then open this link in the app. Nothing is paid from this page.',
    reqGone: 'This link is no longer valid.',
    reqJoin: 'Join the app',
    socialTitle: 'Return to the app',
    socialBody: 'Go back to the Zuz app and try again.',
    payDoneTitle: 'Thank you',
    payDoneBody: 'You can go back to the Zuz app. It shows your payment once it is confirmed.',
    payNotCompletedTitle: 'The payment was not completed',
    payNotCompletedBody: 'Go back to the Zuz app and check the payment there before you try again.',
    deleteTitle: 'Close your account',
    deleteIntro: 'You close your Zuz account in the app.',
    deleteStepsTitle: 'How to close your account',
    deleteStep1: 'Open the Zuz app and sign in. On the Home tab, tap the circle at the top, with your initial or a person in it. It opens Settings, and Close account is at the end of the page.',
    deleteStep2: 'On the Close account screen, tap Close account, and confirm with your passkey when the app asks.',
    deleteEnds: 'Closing the account ends your access to it.',
    deleteHelp: 'Questions about closing your account?',
  },
  he: {
    brand: 'Zuz',
    tagline: 'חשבון בדולר אמריקאי וכרטיס וירטואלי לאנשים שעמותה תומכת בהם, במימון העמותה. Zuz היא האפליקציה לכך.',
    support: 'פנייה לתמיכה',
    legal: 'מסמכים משפטיים',
    legalIntro: 'הנוסחים שבתוקף. כל עמוד מציג את הגרסה ואת התאריך שבו נכנסה לתוקף.',
    version: 'גרסה',
    inForce: 'בתוקף מתאריך',
    fingerprint: 'טביעת אצבע של הנוסח (SHA-256)',
    supportTitle: 'תמיכה',
    supportBody: 'כתבו לנו ונענה בדואר אלקטרוני.',
    skip: 'דלג לתוכן',
    home: 'דף הבית',
    langName: 'עברית',
    reqTitle: 'בקשה לכסף',
    reqGeneric: 'מישהו ביקש ממך כסף. קודם מצטרפים לאפליקציה, ואז פותחים את אותו קישור באפליקציה כדי לראות את הבקשה ולהחליט.',
    reqAsks: 'מבקש/ת ממך',
    reqSomeone: 'מישהו',
    reqNext: 'מצטרפים לאפליקציה ואז פותחים את הקישור באפליקציה. שום תשלום לא מתבצע מהעמוד הזה.',
    reqGone: 'הקישור הזה כבר לא תקף.',
    reqJoin: 'הצטרפות לאפליקציה',
    socialTitle: 'חזרה לאפליקציה',
    socialBody: 'חזרו לאפליקציית Zuz ונסו שוב.',
    payDoneTitle: 'תודה',
    payDoneBody: 'אפשר לחזור לאפליקציית Zuz. התשלום יופיע בה אחרי שיאושר.',
    payNotCompletedTitle: 'התשלום לא הושלם',
    payNotCompletedBody: 'חזרו לאפליקציית Zuz ובדקו שם את התשלום לפני ניסיון נוסף.',
    deleteTitle: 'סגירת החשבון',
    deleteIntro: 'סוגרים את חשבון Zuz מתוך האפליקציה.',
    deleteStepsTitle: 'איך סוגרים את החשבון',
    deleteStep1: 'פותחים את אפליקציית Zuz ונכנסים. בלשונית בית, לוחצים על העיגול למעלה, עם האות הראשונה של שמכם או ציור של אדם. נפתח עמוד ההגדרות, וסגירת החשבון נמצאת בסופו.',
    deleteStep2: 'במסך סגירת החשבון, לוחצים על סגירת החשבון, ומאשרים עם מפתח הגישה כשהאפליקציה מבקשת.',
    deleteEnds: 'סגירת החשבון מסיימת את הגישה אליו.',
    deleteHelp: 'שאלות על סגירת החשבון?',
  },
} as const satisfies Record<Lang, Record<string, string>>;

/**
 * COPY SLOT, EMPTY ON PURPOSE (T-1697). What closing an account does to a member's data (what is erased, what is kept, for how long) is
 * not written here: that wording belongs to a later, owner-reviewed card (PRV-203). The delete-account page renders a slot only when it
 * has text, so filling it is one edit here, with that card's test. Until then the page states nothing about data.
 */
export const DELETE_ACCOUNT_DATA_SLOT: Record<Lang, string> = { en: '', he: '' };

export const DIR: Record<Lang, 'ltr' | 'rtl'> = { en: 'ltr', he: 'rtl' };

/**
 * What the site must not offer while phase 1 does not do it, in English and Hebrew (T-2313). Only the tests read it: they hold the copy and
 * every built page to it. When one of these goes on for members, its card takes the entry out together with the new words.
 */
const NOT_OFFERED: Readonly<Record<string, readonly RegExp[]>> = {
  'send money': [
    /\b(?:send|transfer|wire|wiring|move|moving)(?:s|ing|ring)?\s+(?:\w+\s+){0,2}(?:money|cash|funds|dollars|payments?)\b/i,
    /(?:שלח|שליח|לשלוח|שולח|העבר|להעביר|מעביר)[א-ת]*\s+(?:[א-ת]+\s+)?(?:ה?כסף|כספים|דולר)/,
  ],
  'add money': [
    /\b(?:add|load|deposit)(?:s|ing)?\s+(?:\w+\s+){0,2}(?:money|cash|funds|dollars)\b|\btop(?:ping)?[ -]?ups?\b/i,
    /(?:הוספ|להוסיף|הוסיפ|מוסיפ|הפקד|להפקיד|מפקיד)[א-ת]*\s+(?:[א-ת]+\s+)?(?:ה?כסף|כספים|דולר)|טעינת|לטעון|הטענת/,
  ],
  'convert currency': [/\bconver(?:t|ts|ting|sion|sions)\b|\bcurrenc(?:y|ies)\b|\bexchange rates?\b/i, /המר(?:ה|ת|ות)(?![א-ת])|להמיר|ממיר|מטבע|שער חליפין/],
  shekels: [/\bshekels?\b|\bILS\b|\bNIS\b|₪/i, /שקל|ש"ח|ש״ח/],
  'money to Israel': [/\bto Israel\b/i, /לישראל/],
  membership: [/\bmemberships?\b/i, /חברות(?![א-ת])|דמי חבר|מנוי/],
  'help line': [/\bhelp ?lines?\b|\bhotlines?\b|\b(?:any|every) hour\b|\baround the clock\b|24\/7/i, /קו ה?עזרה|קו חם|בכל שעה|מסביב לשעון/],
};

/** The names of what `text` offers from the list above; empty means clean. */
export const offersIn = (text: string): string[] =>
  Object.entries(NOT_OFFERED)
    .filter(([, words]) => words.some((w) => w.test(text)))
    .map(([offer]) => offer);
