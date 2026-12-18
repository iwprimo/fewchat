// Who this FewChat runs for: the one file that names the account and the business. Everything else reads it.
// `npm run setup` builds src/brand.ts from this template and your answers in fewchat.config.json; a value you haven't
// given yet stays a REPLACE marker, and `npm run deploy` refuses while one is left.

// Your Worker's public address: tracked links, button links and alert taps point here.
export const ORIGIN = "https://fewchat.REPLACE-SUBDOMAIN.workers.dev";
export const IG_HANDLE = "REPLACE_IG_HANDLE"; // the Instagram account, no @
export const BUSINESS = "REPLACE_BUSINESS_NAME"; // who operates the app, on the privacy policy and terms (your company, or your name)
export const SITE = "REPLACE_WEBSITE"; // e.g. example.com
export const CONTACT_EMAIL = "REPLACE_CONTACT_EMAIL"; // privacy + data deletion requests

