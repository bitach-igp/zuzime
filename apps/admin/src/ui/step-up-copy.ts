// What the step-up prompt and the route wrapper share (T-1495). No server imports: the prompt is a client component.
export const STEP_UP_ERROR = 'STEP_UP_REQUIRED';
/** Sent by the page's step-up prompt (app/StepUpPrompt.tsx) on the form posts it makes itself. */
export const STEP_UP_PROMPT_HEADER = 'x-zuz-step-up-prompt';
/** On an action's answer whose words are about an outcome that is not known (T-2212): the prompt shows them, also on a 5xx. */
export const UNKNOWN_WORDS_HEADER = 'x-zuz-unknown-words';
export const STEP_UP_NEEDED_COPY = 'This action needs a fresh passkey confirmation. Confirm below, then submit it again.';
export const STEP_UP_CANCELLED_COPY = 'The passkey confirmation did not finish, so nothing was changed. Try again when you are ready.';
/** For a send with no clear answer: it never says that the action was or was not done. */
export const STEP_UP_UNKNOWN_COPY = 'No clear answer came back, so this action may or may not have been done. Open this page again and check before you submit it again.';
export const STEP_UP_CONFIRMED_COPY = 'Confirmed. Submit the action again.';
export const STEP_UP_FAILED_COPY = 'The action still needs a passkey confirmation, so nothing was changed. Try again.';
