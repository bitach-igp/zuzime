// The join page's copy, English and Hebrew (T-2079, REQ-INS-031). Every line the page can show is here, the ones its script will need
// included: the page carries them in its markup, so the script holds no text of its own.
// The banking partner is never named (REQ-CRD-011). The category words are the app's (`profile.category.*`); a test holds them equal.
import type { Lang } from './legal.ts';

/**
 * The versions of the notice in the partner step; the API records the one a submission carries, and takes them all at any time. New wording
 * needs a new version. `partner-email-v1` has both lines of the notice; `account-funding-v1` has the one about funds (T-2099).
 */
export const JOIN_NOTICE_VERSIONS = ['partner-email-v1', 'account-funding-v1'] as const;
export type JoinNoticeVersion = (typeof JOIN_NOTICE_VERSIONS)[number];
/** The version of a build that names none. */
export const JOIN_NOTICE_VERSION: JoinNoticeVersion = 'partner-email-v1';

const en = {
  title: 'Join Zuz',
  noScript: 'To continue, open this link in a browser with JavaScript on.',
  opening: 'Opening your link…',
  invitedBy: 'You were invited by',
  institution: 'Your organization',

  phoneTitle: 'Your phone number',
  phoneLabel: 'Phone number',
  phoneHint: 'We will text a 6-digit code to it. For a number from another country, start with + and the country code.',
  phoneError: 'Enter the full number, starting with + and the country code.',
  phoneButton: 'Send code',

  codeTitle: 'Enter the code',
  codeLabel: 'Verification code',
  codeHint: 'The 6 digits we sent to your phone.',
  codeError: 'That code is not right. Check it and try again.',
  codeButton: 'Confirm',
  codeSentTo: 'Sent to',
  codeResend: 'Send a new code',
  codeResent: 'We sent a new code. Only the newest one works.',
  codeChange: 'Change the number',

  detailsTitle: 'Your details',
  firstName: 'First name',
  firstNameError: 'Enter your first name.',
  lastName: 'Last name',
  lastNameError: 'Enter your last name.',
  email: 'Email',
  emailError: 'Enter a valid email address.',
  dateOfBirth: 'Date of birth',
  dateOfBirthError: 'Enter your date of birth.',
  category: 'I am a',
  categoryError: 'Choose one.',
  privacy: 'Privacy policy',
  detailsButton: 'Continue',

  partnerTitle: 'Before you send',
  partnerTerms: "Our banking partner's terms will be shown here when they are available.",
  noticeEmail: 'After your organization approves your request, you will get an email from our banking partner.',
  noticeFunds: 'An organization funds the account, so you do not add money.',
  partnerButton: 'Send my details',

  doneTitle: 'We received your details',
  doneBody: 'Your organization will review them. You can close this page.',
  doneNext: 'When your organization approves, get the Zuz app and sign in with this phone number.',

  goneTitle: 'This link is not valid',
  goneBody: 'Ask your organization for a new link.',
  goneReopen: 'To continue, open the link from your organization again. If it still does not open, ask for a new one.',
  goneUnsure: 'Your details may have been received. Ask your organization before you try again.',

  // A 429 has a line for each call. Only `busy` is a limit that a minute ends: a link has five codes and a phone three in ten minutes, and
  // a code that was tried too often stays spent.
  busy: 'Too many attempts. Wait a minute and try again.',
  busyCode: 'Too many codes were asked for. Wait 10 minutes and try again. If that does not help, ask your organization for a new link.',
  busyVerify: 'Too many attempts. Send a new code, or wait a minute and try again.',
  spent: 'This code can no longer be used. Send a new one.',
  unsupported: 'We cannot send a code to this number. Try another number.',
  server: 'Something went wrong on our side. Try again in a few minutes.',
  offline: 'We got no answer. Check your connection and try again.',
  ended: 'Your phone needs to be confirmed again. What you typed is still here.',
  minimumAge: 'You must be 14 or older to join.',

  categories: {
    soldier: 'Soldier',
    lone_soldier: 'Lone soldier',
    yeshiva_student: 'Yeshiva student',
    seminary_student: 'Seminary student',
    university_student: 'University student',
    rabbi: 'Rabbi',
    camper: 'Camper',
    volunteer: 'Volunteer',
    program_participant: 'Program participant',
    other: 'Other',
  },
};

export type JoinCopy = typeof en;

// DRAFT, unreviewed (T-2079): joins the open Hebrew copy review. The category words are the app's own.
const he: JoinCopy = {
  title: 'הצטרפות ל־Zuz',
  noScript: 'כדי להמשיך, פתחו את הקישור בדפדפן שבו JavaScript פועל.',
  opening: 'הקישור נפתח…',
  invitedBy: 'ההזמנה נשלחה מאת',
  institution: 'הארגון שלכם',

  phoneTitle: 'מספר הטלפון שלכם',
  phoneLabel: 'מספר טלפון',
  phoneHint: 'נשלח אליו קוד בן 6 ספרות בהודעה. מספר ממדינה אחרת מתחיל ב־+ ובקידומת המדינה.',
  phoneError: 'הזינו את המספר המלא, שמתחיל ב־+ ובקידומת המדינה.',
  phoneButton: 'שליחת קוד',

  codeTitle: 'הזינו את הקוד',
  codeLabel: 'קוד אימות',
  codeHint: '6 הספרות ששלחנו לטלפון שלכם.',
  codeError: 'הקוד לא נכון. בדקו אותו ונסו שוב.',
  codeButton: 'אישור',
  codeSentTo: 'נשלח אל',
  codeResend: 'שליחת קוד חדש',
  codeResent: 'שלחנו קוד חדש. רק הקוד האחרון תקף.',
  codeChange: 'שינוי המספר',

  detailsTitle: 'הפרטים שלכם',
  firstName: 'שם פרטי',
  firstNameError: 'הזינו שם פרטי.',
  lastName: 'שם משפחה',
  lastNameError: 'הזינו שם משפחה.',
  email: 'מייל',
  emailError: 'הזינו כתובת מייל תקינה.',
  dateOfBirth: 'תאריך לידה',
  dateOfBirthError: 'הזינו תאריך לידה.',
  category: 'אני',
  categoryError: 'בחרו אפשרות אחת.',
  privacy: 'מדיניות הפרטיות',
  detailsButton: 'המשך',

  partnerTitle: 'לפני השליחה',
  partnerTerms: 'התנאים של השותף הבנקאי שלנו יוצגו כאן כשיהיו זמינים.',
  noticeEmail: 'אחרי אישור הבקשה על ידי הארגון שלכם, תקבלו מייל מהשותף הבנקאי שלנו.',
  noticeFunds: 'ארגון מממן את החשבון, ולכן אין צורך להוסיף כסף.',
  partnerButton: 'שליחת הפרטים',

  doneTitle: 'קיבלנו את הפרטים שלכם',
  doneBody: 'הארגון שלכם יבדוק אותם. אפשר לסגור את העמוד.',
  doneNext: 'אחרי האישור של הארגון, הורידו את אפליקציית Zuz והיכנסו עם מספר הטלפון הזה.',

  goneTitle: 'הקישור הזה לא תקף',
  goneBody: 'בקשו מהארגון שלכם קישור חדש.',
  goneReopen: 'פתחו שוב את הקישור שקיבלתם. אם הוא עדיין לא נפתח, בקשו מהארגון שלכם קישור חדש.',
  goneUnsure: 'ייתכן שהפרטים שלכם התקבלו. שאלו את הארגון שלכם לפני ניסיון נוסף.',

  busy: 'יותר מדי ניסיונות. המתינו דקה ונסו שוב.',
  busyCode: 'התבקשו יותר מדי קודים. המתינו 10 דקות ונסו שוב. אם זה לא עוזר, בקשו מהארגון שלכם קישור חדש.',
  busyVerify: 'יותר מדי ניסיונות. שלחו קוד חדש, או המתינו דקה ונסו שוב.',
  spent: 'אי אפשר להשתמש יותר בקוד הזה. שלחו קוד חדש.',
  unsupported: 'אי אפשר לשלוח קוד למספר הזה. נסו מספר אחר.',
  server: 'משהו השתבש אצלנו. נסו שוב בעוד כמה דקות.',
  offline: 'לא התקבלה תשובה. בדקו את החיבור ונסו שוב.',
  ended: 'צריך לאמת שוב את הטלפון. מה שהקלדתם נשמר בעמוד.',
  minimumAge: 'ההצטרפות היא מגיל 14 ומעלה.',

  categories: {
    soldier: 'חייל או חיילת',
    lone_soldier: 'חייל בודד או חיילת בודדה',
    yeshiva_student: 'תלמיד ישיבה',
    seminary_student: 'תלמידת מדרשה',
    university_student: 'סטודנט או סטודנטית',
    rabbi: 'רב',
    camper: 'מחנאי או מחנאית',
    volunteer: 'מתנדב או מתנדבת',
    program_participant: 'משתתף או משתתפת בתוכנית',
    other: 'אחר',
  },
};

export const JOIN_COPY: Record<Lang, JoinCopy> = { en, he };
