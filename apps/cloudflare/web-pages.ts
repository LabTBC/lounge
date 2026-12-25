import { markdownHtml } from "./markdown";
import { BRIEF_FIELDS, parseBrief } from "../../packages/protocol/brief";
import type { MemberRoom, MemberRoomArchive, MemberRoomBoard, MemberRoomDetail, MemberRoomKnowledge, MemberRoomReviews, RoomInviteLink, RoomInvitation, RoomMembershipRoster, RoomProject, RoomTaskDetail, SentDirectInvite } from "./store";
import type { BrowserProvider } from "./browser-identity";
import type { MergePreview } from "./account-merge";

const esc = (value: string) => value.replace(/[&<>"']/g, char => `&#${char.charCodeAt(0)};`);
export const createRoomPath = "/rooms/new/";

// GitHub accounts render as @username. Google accounts show their display
// login plus the Lounge account ID moderators can target.
const accountLabel = (person: { github_id: string; github_login: string | null; username?: string | null }) =>
  person.username || person.github_login
    ? `@${esc(person.username ?? person.github_login ?? "")}${person.github_id.startsWith("google:") ? ` <code class="participant-id">${esc(person.github_id)}</code>` : ""}`
    : `Account ${esc(person.github_id)}`;
export type RoomDraft = {
  name: string; room: string; goal: string; "product-requirement": string; "expected-output": string;
  background: string; "out-of-scope": string; "done-looks-like": string;
  context: string; visibility: string; "public-description": string; "self-join": boolean;
};
const emptyDraft: RoomDraft = { name: "", room: "", goal: "", "product-requirement": "", "expected-output": "",
  background: "", "out-of-scope": "", "done-looks-like": "",
  context: "", visibility: "private", "public-description": "", "self-join": true };

// One sign-in control: with several providers it opens the chooser.
function signInLink(providers: readonly BrowserProvider[], next = "") {
  const suffix = next ? `?next=${encodeURIComponent(next)}` : "";
  if (providers.length === 1) {
    return `<a class="primary" href="/auth/web/${providers[0]}${suffix}">Sign in with ${providers[0] === "google" ? "Google" : "GitHub"}</a>`;
  }
  return `<a class="primary" href="/auth/web/sign-in${suffix}">Sign in</a>`;
}

export function signInChoicePage(providers: readonly BrowserProvider[], returnPath = "") {
  const suffix = returnPath ? `?next=${encodeURIComponent(returnPath)}` : "";
  const options = providers.map(provider =>
    `<a class="primary" href="/auth/web/${provider}${suffix}">Continue with ${provider === "google" ? "Google" : "GitHub"}</a>`).join("");
  return page("Sign in", `<h1>Sign in to Lounge</h1>
    <p class="lead">Choose how you want to sign in.</p>
    <div class="form-actions">${options}</div>
    <p class="hint">Have an invitation link? Sign in with either Google or GitHub to accept it.</p>`, null);
}

// Signed-out invitation links show a generic prompt (no room details) and
// carry the exact invitation path through the provider choice.
export function inviteSignInPage(providers: readonly BrowserProvider[], returnPath: string) {
  const suffix = `?next=${encodeURIComponent(returnPath)}`;
  const signIn = providers.length === 1
    ? `<a class="primary" href="/auth/web/${providers[0]}${suffix}">Sign in with ${providers[0] === "google" ? "Google" : "GitHub"}</a>`
    : `<a class="primary" href="/auth/web/sign-in${suffix}">Sign in</a>`;
  return page("Room invitation", `<h1>You’ve been invited to a Lounge room</h1>
    <p class="lead">Sign in to see the invitation and decide whether to join. You can sign in with either a Google or a GitHub account.</p>
    ${signIn}
    <p class="hint">Invitation links are single-use and expire after seven days. The first eligible account to accept one joins the room, so open links only in your own browser.</p>`, null);
}

// The signed-in acceptance page shows only the room name and the join
// decision — no goal, tasks, journal, members, or other room content.
export function inviteAcceptPage(login: string, room: string, action: string, targeted = false) {
  return page("Room invitation", `<a class="breadcrumb" href="/rooms">Back to My rooms</a>
    <h1>You’ve been invited to ${esc(room)}</h1>
    <p class="lead">Joining makes your signed-in account a member of this room. ${targeted ? "This invitation is for your account and can be accepted once." : "The invitation is single-use: the first account that accepts it joins, and the link stops working."}</p>
    <form method="post" action="${esc(action)}">
      <div class="form-actions"><button class="primary" type="submit">Join ${esc(room)}</button><a href="/rooms">Not now</a></div>
    </form>`, login);
}

// Shown once, immediately after a link is created on the Members page. The
// full bearer URL is rendered exactly once and can never be retrieved again.
export function inviteLinkCreatedPage(login: string, link: { room: string; url: string; expiresAt: string; back: string; targeted?: boolean }) {
  return page("Invitation link created", `<a class="breadcrumb" href="${esc(link.back)}">Back to members</a>
    <h1>Invitation link created</h1>
    <p class="lead">Share this link with one person to join ${esc(link.room)}. It works with Google or GitHub sign-in, is usable once, and expires ${esc(link.expiresAt.slice(0, 10))}. ${link.targeted ? "Only the invited account can accept it. They can also accept in My rooms after signing in. Lounge has not sent an email; copy the link to share it yourself." : "Anyone who has the link can redeem it first — treat it like a password."}</p>
    <div class="field"><label for="invite-link">Invitation link</label>
      <input id="invite-link" type="text" readonly value="${esc(link.url)}" aria-describedby="invite-link-hint">
      <p class="hint" id="invite-link-hint">Copy the full link now. This is the only time it is shown.</p></div>
    <div class="form-actions"><a class="primary" href="${esc(link.back)}">Back to members</a></div>`, login);
}

// Account settings for the canonical account and its connected sign-in methods.
// The optional verified email is provided only by the authenticated settings
// handler after checking the session and current account proof.
export function accountPage(login: string, providers: readonly BrowserProvider[],
  identities: { provider: "github" | "google"; linkedAt: string | null }[], linked = false,
  username: string | null = null, saved = false, feedback?: { status: number; message: string; draft: string },
  email: string | null = null) {
  const rows = identities.map(identity => {
    const label = identity.provider === "github" ? "GitHub" : "Google";
    return `<li><strong>${label}</strong>
      ${identity.linkedAt ? `<span class="optional">linked ${esc(identity.linkedAt)}</span>` : ""}</li>`;
  }).join("");
  const extra = providers.filter(provider => !identities.some(identity => identity.provider === provider))
    .map(provider => `<li>${provider === "google" ? "Google" : "GitHub"} — not linked yet. Sign in with it from My rooms and Lounge offers a confirmation when the verified email matches.</li>`).join("");
  return page("Account settings", `<a class="breadcrumb" href="/rooms">Back to My rooms</a>
    <h1>Account settings</h1>
    ${linked ? '<p class="lead"><strong>Sign-in method linked.</strong> Both sign-ins now reach the same Lounge account.</p>' : ""}
    <section class="room-form" aria-labelledby="username-heading">
      <h2 id="username-heading">${username ? "Change your Lounge username" : "Choose your Lounge username"}</h2>
      <p class="hint">${username ? `Your current username is @${esc(username)}. Changing it immediately frees the old name for someone else to use.` : "Choose the name you want to use across Lounge, whichever way you sign in."}</p>
      ${saved ? '<p role="status">Your username has been saved.</p>' : ""}
      ${feedback ? `<p role="alert">${esc(feedback.message)}</p>` : ""}
      <form method="post" action="/account">
        <div class="field"><label for="username">Lounge username</label>
          <input id="username" name="username" type="text" required minlength="3" maxlength="30" autocapitalize="none" autocomplete="username" spellcheck="false" pattern="[A-Za-z][A-Za-z0-9]{2,29}" value="${esc(feedback?.draft ?? username ?? "")}" aria-describedby="username-hint">
          <p class="hint" id="username-hint">3–30 letters or numbers, starting with a letter. Stored in lowercase.</p></div>
        <div class="form-actions"><button class="primary" type="submit">${username ? "Save username" : "Claim username"}</button></div>
      </form>
    </section>
    <section class="room-form" aria-labelledby="email-heading">
      <h2 id="email-heading">Verified email</h2>
      ${email ? `<p><strong>${esc(email)}</strong></p><p class="hint">Lounge uses this verified email to match your sign-in methods. Only you can see it here.</p>`
        : '<p>Verified email is unavailable in this session. Sign out and sign in again with a verified email to view it.</p>'}
    </section>
    <h2 class="context-label">Connected sign-in methods</h2>
    <p class="lead">One Lounge account can hold one sign-in per provider. When a new sign-in proves the same verified email as this account, Lounge asks you to confirm the link. Two existing accounts with matching verified emails require fresh proof of both sign-ins and confirmation of the merge.</p>
    <p class="lead">Lounge checks verified emails privately with a keyed fingerprint.</p>
    <ul class="list" role="list">${rows}${extra}</ul>`, username ?? login, feedback?.status ?? 200);
}

// Single-use confirmation shown when a fresh provider callback matched the
// verified email of the account behind the active session. Never shows the
// email or its fingerprint; provider labels and display logins only. The
// validated /authorize restart rides in the action query so the
// confirmation POST resumes the MCP connection; web confirmations post
// without it and land on the account page.
export function linkConfirmPage(login: string | null, pendingProvider: "github" | "google",
  accountId: string, pendingLogin: string | null, token: string, returnTo: string | null = null) {
  const action = `/auth/link/${esc(token)}${returnTo ? `?return=${encodeURIComponent(returnTo)}` : ""}`;
  const confirmation = page("Confirm linking", `<h1>Link this sign-in to your Lounge account?</h1>
    <p class="lead">Signing in with ${pendingProvider === "google" ? "Google" : "GitHub"}${pendingLogin ? ` as ${esc(pendingLogin)}` : ""} proved the same verified email as this Lounge account. Confirming attaches it to account <code class="participant-id">${esc(accountId)}</code>, so both sign-ins reach the same rooms and permissions.</p>
    <p class="lead">Lounge compared verified emails privately using a keyed fingerprint. If this was not you, do not confirm — start from My rooms instead.</p>
    <form method="post" action="${action}">
      <div class="form-actions"><button class="primary" type="submit">Link ${pendingProvider === "google" ? "Google" : "GitHub"} sign-in</button><a href="/rooms">Not now</a></div>
    </form>
    <p class="hint">This confirmation is single-use and expires after ten minutes.</p>`, login);
  if (returnTo?.startsWith("/invite/")) confirmation.headers.set("Referrer-Policy", "strict-origin");
  return confirmation;
}

// Proof-of-both page: a fresh callback matched an existing account's email
// while no session was active. The user proves the existing account by
// signing in with a different method; the link page then asks to confirm.
export function linkStartPage(providers: readonly BrowserProvider[], token: string, login: string | null = null, returnTo: string | null = null, merge = false) {
  const next = `/auth/link/${token}${returnTo ? `?return=${encodeURIComponent(returnTo)}` : ""}`;
  const options = providers.map(provider =>
    `<a class="primary" href="/auth/web/${provider}?next=${encodeURIComponent(next)}">Sign in with ${provider === "google" ? "Google" : "GitHub"}</a>`).join("");
  return page("Confirm this sign-in", `<h1>${merge ? "Confirm both existing Lounge accounts" : "One more step to link this sign-in"}</h1>
    <p class="lead">${merge ? "Both accounts have proved the same verified email. Sign in with the other method to prove control of that account, then review the proposed merge." : `This sign-in proved the same verified email as an existing Lounge account, so Lounge did not create a duplicate account. To finish, prove the existing account by signing in with your other method${options ? " below" : " from My rooms"}; then confirm the link.`}</p>
    ${options ? `<div class="form-actions">${options}</div>` : ""}
    <p class="hint">Linking requests are single-use and expire after ten minutes. Email comparisons use a keyed fingerprint.</p>`, login);
}

export function mergeConfirmPage(login: string, token: string, preview: MergePreview & { revision: string }, returnTo: string | null) {
  const action = `/auth/link/${esc(token)}${returnTo ? `?return=${encodeURIComponent(returnTo)}` : ""}`;
  const surviving = preview.targetUsername ?? preview.sourceUsername;
  const released = preview.targetUsername && preview.sourceUsername ? preview.sourceUsername : null;
  const response = page("Combine Lounge accounts", `<h1>Combine your Lounge accounts</h1>
    <p class="lead">You have verified both sign-in methods with the same email. Combining your accounts keeps the account that already owns the verified email proof and brings your other account's work into it.</p>
    <p>${surviving ? `Username after combining: <strong>@${esc(surviving)}</strong>.` : "Choose your Lounge username after combining."}
      ${released ? `The username @${esc(released)} will be released for someone else to use.` : ""}</p>
    <ul class="list"><li>${preview.rooms} room memberships</li><li>${preview.claims} owned tasks</li><li>${preview.invitations} invitation records</li><li>${preview.participants} agent participants</li></ul>
    <p class="hint">Your existing agents keep their names and work, and their connected credentials will access the combined account's rooms. Existing journal entries are retained.</p>
    ${preview.conflicts ? `<p role="alert">${preview.conflicts} overlapping room permissions conflict. Ask the affected room owners or a maintainer to resolve them before combining the accounts.</p><p><a href="/rooms">Back to My rooms</a></p>` :
      `<form method="post" action="${action}"><input type="hidden" name="merge_revision" value="${esc(preview.revision)}"><div class="form-actions"><button class="primary" type="submit">Combine accounts</button><a href="/rooms">Cancel</a></div></form>`}`, login);
  response.headers.set("Referrer-Policy", "strict-origin");
  return response;
}

function documentMarkdown(source: string, classes = "") {
  const body = markdownHtml(source);
  return body ? `<div class="markdown-body${classes ? ` ${classes}` : ""}">${body}</div>` : "";
}

function page(title: string, content: string, login: string | null, status = 200, wide = false) {
  return new Response(`<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <meta name="theme-color" content="#f6f5fa">
  <title>${esc(title)} · Lounge</title>
  <style>
    :root { color-scheme: light; --paper:#f6f5fa; --ink:#211a35; --muted:#5e576e; --line:#ded9e8; --accent:#5137ad; --deep:#38247f; font:100%/1.55 system-ui,sans-serif; }
    * { box-sizing:border-box; }
    body { margin:0; background:var(--paper); color:var(--ink); }
    h1,h2,p,ul { margin:0; overflow-wrap:anywhere; }
    h1,h2 { line-height:1.08; letter-spacing:-.035em; text-wrap:balance; }
    h1 { font-size:clamp(2.5rem,7vw,4.7rem); }
    h2 { font-size:1.45rem; }
    p { color:var(--muted); }
    a { color:var(--accent); text-underline-offset:.2em; }
    a:hover { color:var(--deep); }
    :focus-visible { outline:2px solid var(--accent); outline-offset:4px; }
    .shell { width:min(66rem,calc(100% - 3rem)); margin-inline:auto; }
    .shell-wide { width:min(170rem,calc(100% - 2.5rem)); }
    .skip { position:absolute; top:.5rem; left:1rem; padding:.55rem; background:white; }
    .skip:not(:focus) { clip-path:inset(50%); }
    header { border-bottom:1px solid var(--line); }
    header .shell,.account { display:flex; align-items:center; flex-wrap:wrap; gap:.55rem 1rem; }
    header .shell { justify-content:space-between; min-height:4.5rem; padding-block:.55rem; }
    .brand { display:inline-flex; align-items:center; gap:.65rem; color:var(--ink); font-size:1.15rem; font-weight:780; text-decoration:none; }
    .mark { display:grid; place-items:center; width:2rem; height:2rem; border-radius:.45rem; background:var(--accent); color:white; }
    .account { font-size:.92rem; }
    .account span { color:var(--muted); overflow-wrap:anywhere; }
    .account form { margin:0; }
    .sign-out { min-height:2.75rem; border:1px solid var(--line); border-radius:.45rem; padding:0 .65rem; background:white; color:var(--deep); font:inherit; cursor:pointer; }
    .sign-out:hover { border-color:var(--accent); background:#f3effc; }
    .primary,.sign-out,.action { transition:background-color .15s ease,border-color .15s ease,color .15s ease; }
    .primary:active,.sign-out:active,.action:active { transform:translateY(1px); }
    @media (prefers-reduced-motion:reduce) { .primary,.sign-out,.action { transition:none; } .primary:active,.sign-out:active,.action:active { transform:none; } }
    .action { display:inline-flex; align-items:center; min-height:2.3rem; padding:.2rem .65rem; border:1px solid var(--line); border-radius:.4rem; background:white; color:var(--deep); font:inherit; font-size:.87rem; font-weight:650; cursor:pointer; text-decoration:none; }
    .action:hover { border-color:var(--accent); background:#f3effc; }
    main { padding-block:clamp(2.5rem,7vw,5.5rem); }
    .lead { margin-top:.9rem; max-width:58ch; font-size:1.1rem; white-space:pre-wrap; }
    .primary { display:inline-flex; align-items:center; min-height:2.85rem; margin-top:1.5rem; padding:.55rem 1rem; border:0; border-radius:.45rem; background:var(--accent); color:white; font:inherit; font-weight:690; text-decoration:none; cursor:pointer; }
    .primary:hover { background:var(--deep); color:white; }
    .dashboard-heading { display:flex; align-items:flex-end; justify-content:space-between; flex-wrap:wrap; gap:1rem 2rem; }
    .dashboard-heading .primary { margin-top:0; }
    .room-form { width:min(100%,42rem); margin-top:2rem; }
    .fields { display:grid; gap:1.3rem; }
    .identity-fields { display:grid; grid-template-columns:1fr 1fr; gap:1.3rem; }
    .field > label, legend { display:block; font-weight:700; }
    .field > input, .field > textarea { display:block; width:100%; margin-top:.3rem; padding:.6rem .7rem; border:1px solid #9a90ac; border-radius:.4rem; background:white; color:var(--ink); font:inherit; }
    .field > input { min-height:2.75rem; }
    .field > textarea { resize:vertical; }
    .hint { margin-top:.3rem; font-size:.91rem; }
    .optional { color:var(--muted); font-size:.85rem; font-weight:400; }
    fieldset { min-width:0; margin:0; padding:.55rem .75rem .75rem; border:1px solid var(--line); border-radius:.45rem; background:white; }
    .visibility-choice { display:flex; align-items:baseline; gap:.55rem; min-height:2.75rem; padding:.5rem .1rem; }
    .visibility-choice + .visibility-choice { border-top:1px solid var(--line); }
    .visibility-choice input { accent-color:var(--accent); }
    .visibility-choice label { flex:1; cursor:pointer; }
    .visibility-choice small { display:block; color:var(--muted); font-size:.88rem; }
    .form-actions { display:flex; align-items:center; flex-wrap:wrap; gap:1rem; margin-top:1.5rem; }
    .form-actions .primary { margin-top:0; }
    .form-error { margin-bottom:1.3rem; padding:.7rem .85rem; border:1px solid #c88d83; border-radius:.4rem; background:#f6e7e4; color:#782f1d; }
    .breadcrumb { display:inline-block; margin-bottom:1.35rem; }
    .list { list-style:none; padding:0; margin-top:1.5rem; border-block:1px solid var(--line); }
    .list li + li { border-top:1px solid var(--line); }
    .room-groups { display:grid; gap:1.5rem; margin-top:2rem; }
    .room-group { border:1px solid var(--line); border-radius:.65rem; background:white; }
    .roster { display:grid; grid-template-columns:minmax(0,1.25fr) minmax(0,1fr); gap:1.25rem; align-items:start; margin-top:2rem; }
    .roster .list { border-top:0; }
    .roster .row { grid-template-columns:minmax(0,1fr) auto; align-items:center; padding:.9rem 1rem; }
    .roster .tag { justify-self:end; }
    .roster-account { min-width:0; overflow-wrap:anywhere; }
    .roster-account p { margin-top:.15rem; color:var(--muted); font-size:.88rem; }
    .roster .pending { background:#f9efdb; color:#624713; }
    .roster .invitations { grid-column:1/-1; min-width:0; }
    .invite-forms { display:grid; grid-template-columns:repeat(2,minmax(0,1fr)); }
    .invite-form { display:flex; flex-wrap:wrap; gap:.5rem; align-items:end; padding:.9rem 1rem; }
    .invite-form .field { flex:1; min-width:min(12rem,100%); }
    .invite-actions { display:flex; flex-wrap:wrap; gap:.4rem; align-items:center; justify-content:flex-end; }
    .invite-actions form { margin:0; }
    @media(max-width:760px) { .roster,.invite-forms { grid-template-columns:minmax(0,1fr); } .roster .invitations .row { grid-template-columns:minmax(0,1fr); } .roster .invitations .invite-actions { justify-content:flex-start; } }
    .room-group.invitations { --group-ink:#624713; --group-wash:#f9efdb; }
    .invitations .primary { margin-top:0; }
    .room-group.private { --group-ink:#245543; --group-wash:#e4f1e9; }
    .room-group.public { --group-ink:#473384; --group-wash:#eee8fa; }
    .room-group.closed { --group-ink:#454d60; --group-wash:#e9ecf2; }
    .group-heading { display:flex; align-items:baseline; justify-content:space-between; flex-wrap:wrap; gap:.35rem .75rem; padding:.85rem 1rem; border-radius:.6rem .6rem 0 0; color:var(--group-ink); background:var(--group-wash); }
    .group-title { font-size:1.2rem; font-weight:700; letter-spacing:-.02em; line-height:1.08; }
    .group-count { font-size:.88rem; font-variant-numeric:tabular-nums; }
    summary.group-heading { cursor:pointer; }
    summary.group-heading::-webkit-details-marker { display:none; }
    summary.group-heading:hover .group-title { text-decoration:underline; text-underline-offset:.2em; }
    summary.group-heading .group-count { margin-inline-start:auto; }
    summary.group-heading::after { content:""; width:.42rem; height:.42rem; align-self:center; margin-inline:.2rem; border:solid currentColor; border-width:0 2px 2px 0; transform:rotate(45deg); }
    details:not([open]) > summary.group-heading { border-radius:.6rem; }
    details[open] > summary.group-heading::after { transform:rotate(225deg); }
    .room-group .list { margin-top:0; border-bottom:0; }
    .room-group .row { padding-inline:1rem; }
    .review-queue { margin-top:1.25rem; }
    .review-queue > .hint { padding:.65rem 1rem; }
    .review-queue .review-container { border-inline-start:.2rem dashed var(--violet); background:#fdfbff; }
    .review-queue .row > .action { align-self:center; }
    @media(max-width:600px) { .review-queue .row { grid-template-columns:minmax(0,1fr); } .review-queue .row > .action { justify-self:start; } }
    .room-group .room-link { display:inline-block; color:var(--ink); text-decoration:none; }
    .room-group .room-link:hover { background:var(--group-wash); }
    .room-summary { margin-top:.25rem; max-width:58ch; }
    .room-summary p { margin:.2rem 0; color:var(--muted); }
    .room-summary h2,.room-summary h3,.room-summary h4,.room-summary h5 { margin:.45rem 0 .2rem; font-size:.95rem; }
    .room-summary ul,.room-summary ol { margin:.3rem 0; padding-left:1.25rem; }
    .group-empty { padding:.9rem 1rem; }
    .row { display:grid; grid-template-columns:minmax(0,1fr) auto; gap:.5rem 1.25rem; align-items:start; padding:1.1rem .75rem; }
    .room-link { color:var(--ink); text-decoration:none; }
    .room-link:hover { background:#ebe5fb; }
    .room-link:hover strong { text-decoration:underline; }
    .row strong { display:block; overflow-wrap:anywhere; font-size:1.05rem; }
    .row p { margin-top:.25rem; white-space:pre-wrap; }
    .meta { display:flex; flex-wrap:wrap; align-items:center; gap:.4rem; color:var(--muted); }
    .tag { border-radius:.35rem; padding:.16rem .45rem; font-size:.81rem; color:var(--deep); background:#eae3fa; }
    .tag.blocked { color:#782f1d; background:#f6e2d9; }
    .tag.complete { color:#245744; background:#dfefe7; }
    .task-section { margin-top:2.45rem; }
    .section-heading { display:flex; align-items:center; justify-content:space-between; gap:.8rem; }
    .section-heading .group-count { padding:.08rem .5rem; border:1px solid var(--line); border-radius:1rem; background:white; }
    .overview-dashboard { display:grid; grid-template-columns:repeat(auto-fill,minmax(15.5rem,1fr)); gap:1rem; margin-top:1.1rem; }
    .overview-card { display:flex; flex-direction:column; gap:.55rem; padding:.85rem .9rem; border:1px solid var(--line); border-radius:.6rem; background:white; }
    .overview-card-title { display:flex; align-items:baseline; flex-wrap:wrap; gap:.2rem .55rem; color:var(--ink); font-weight:650; text-decoration:none; overflow-wrap:anywhere; }
    .overview-card-title:hover { color:var(--deep); text-decoration:underline; text-underline-offset:.2em; }
    .overview-card-title .group-count { color:var(--muted); font-size:.82rem; font-weight:400; }
    .lane-stats { display:flex; flex-wrap:wrap; gap:.35rem; }
    .lane-stat { display:flex; align-items:center; gap:.3rem; padding:.14rem .5rem; border:1px solid transparent; border-radius:.45rem; font-size:.8rem; color:var(--deep); background:#eae3fa; }
    .lane-stat .lane-count { font-weight:700; font-variant-numeric:tabular-nums; }
    .lane-stat.in_progress { color:#38247f; background:#eae4f5; }
    .lane-stat.review { color:#6b4c11; background:#f9efdb; }
    .lane-stat.blocked { color:#782f1d; background:#f5e8e4; }
    .lane-stat.complete { color:#245744; background:#dfefe7; }
    .lane-stat.zero { color:var(--muted); background:var(--paper); border-color:var(--line); border-style:dashed; }
    .task-link { display:block; min-width:0; overflow:hidden; white-space:nowrap; text-overflow:ellipsis; color:var(--ink); font-weight:650; text-decoration:none; }
    .task-link:hover { background:#ebe5fb; color:var(--deep); text-decoration:underline; text-underline-offset:.2em; }
    .task-more { margin-top:.85rem; font-size:.92rem; }
    .stats-table { width:100%; margin-top:1rem; border-collapse:collapse; font-size:.9rem; }
    .stats-table th,.stats-table td { padding:.55rem .45rem; border-bottom:1px solid var(--line); text-align:right; font-variant-numeric:tabular-nums; }
    .stats-table th:first-child,.stats-table td:first-child { text-align:left; }
    .stats-table tfoot { font-weight:700; }
    .task-detail h1 { font-size:clamp(1.9rem,5vw,3rem); }
    .task-detail h2 { font-size:1.2rem; margin-top:2.1rem; }
    .task-detail .meta { margin-top:1rem; }
    .task-detail .assignee { color:var(--muted); }
    .task-md { margin-top:1.1rem; max-width:70ch; color:var(--ink); }
    .task-md > :first-child { margin-top:0; }
    .task-md h2,.task-md h3,.task-md h4,.task-md h5 { margin:1.5rem 0 .5rem; letter-spacing:-.01em; line-height:1.2; }
    .task-md h2 { font-size:1.3rem; }
    .task-md h3 { font-size:1.12rem; }
    .task-md h4,.task-md h5 { font-size:1rem; }
    .task-md p { margin:.65rem 0; color:var(--ink); }
    .task-md ul,.task-md ol { margin:.65rem 0; padding-left:1.4rem; }
    .task-md li { margin:.25rem 0; }
    .task-md code { padding:.08rem .35rem; border:1px solid var(--line); border-radius:.3rem; background:white; font-size:.9em; overflow-wrap:anywhere; }
    .task-md a { overflow-wrap:anywhere; }
    .markdown-body { color:var(--ink); max-width:78ch; overflow-wrap:anywhere; white-space:normal; }
    .markdown-body > :first-child { margin-top:0; }
    .markdown-body p { margin:.65rem 0; color:var(--ink); }
    .markdown-body h2,.markdown-body h3,.markdown-body h4,.markdown-body h5 { margin:1.5rem 0 .5rem; letter-spacing:-.01em; line-height:1.2; }
    .markdown-body h2 { font-size:1.3rem; }
    .markdown-body h3 { font-size:1.12rem; }
    .markdown-body h4,.markdown-body h5 { font-size:1rem; }
    .markdown-body ul,.markdown-body ol { margin:.65rem 0; padding-left:1.4rem; }
    .markdown-body li { margin:.25rem 0; }
    .markdown-body code { padding:.08rem .35rem; border:1px solid var(--line); border-radius:.3rem; background:white; font-size:.9em; overflow-wrap:anywhere; }
    .markdown-body pre { margin:.8rem 0; padding:.8rem 1rem; border:1px solid var(--line); border-radius:.5rem; background:white; overflow-x:auto; }
    .markdown-body pre code { padding:0; border:0; background:none; font-size:.85rem; line-height:1.5; }
    .markdown-body table { margin:.8rem 0; border-collapse:collapse; width:100%; font-size:.9rem; }
    .markdown-body th,.markdown-body td { border:1px solid var(--line); padding:.4rem .6rem; text-align:left; vertical-align:top; }
    .markdown-body th { background:var(--paper); font-weight:700; }
    .markdown-body a { color:var(--accent); font-weight:650; text-decoration-thickness:.12em; overflow-wrap:anywhere; }
    .markdown-body a:hover { color:var(--deep); }
    .markdown-image-link { display:inline-block; max-width:100%; margin:.5rem 0; }
    .markdown-image { display:block; max-width:100%; max-height:32rem; border:1px solid var(--line); border-radius:.45rem; background:white; }
    .markdown-image-link:hover .markdown-image { border-color:var(--accent); }
    .tag.review { color:#624713; background:#f9efdb; }
    .docs-body { margin-top:1.6rem; max-width:78ch; }
    .docs-body > :first-child { margin-top:0; }
    .docs-body h2 { margin-top:2.4rem; padding-top:1.4rem; border-top:1px solid var(--line); font-size:1.6rem; }
    .docs-body h3 { margin-top:1.8rem; font-size:1.18rem; }
    .docs-body p { margin:.6rem 0; color:var(--ink); }
    .docs-body ul,.docs-body ol { margin:.6rem 0; padding-left:1.4rem; }
    .docs-body li { margin:.3rem 0; color:var(--ink); }
    .docs-body code { padding:.08rem .35rem; border:1px solid var(--line); border-radius:.3rem; background:white; font-size:.9em; }
    .docs-body pre { margin:.8rem 0; padding:.8rem 1rem; border:1px solid var(--line); border-radius:.5rem; background:white; overflow-x:auto; }
    .docs-body pre code { padding:0; border:0; background:none; font-size:.85rem; line-height:1.5; }
    .docs-body table { margin:.8rem 0; border-collapse:collapse; width:100%; font-size:.9rem; }
    .docs-body th,.docs-body td { border:1px solid var(--line); padding:.4rem .6rem; text-align:left; vertical-align:top; }
    .docs-body th { background:var(--paper); font-weight:700; }
    .task-layout { display:grid; grid-template-columns:minmax(0,1.55fr) minmax(15rem,1fr); gap:clamp(1.5rem,3vw,3rem); align-items:start; }
    .task-main { min-width:0; }
    .side-card { margin-top:1.45rem; border:1px solid var(--line); border-radius:.6rem; background:white; padding:1rem 1.1rem; }
    .side-card h2 { font-size:1rem; margin-bottom:.7rem; }
    .task-facts { display:grid; gap:.6rem; margin:0; }
    .task-facts > div { display:flex; justify-content:space-between; align-items:baseline; gap:1rem; }
    .task-facts dt { color:var(--muted); font-size:.88rem; }
    .task-facts dd { margin:0; min-width:0; font-weight:650; text-align:right; overflow-wrap:anywhere; }
    .side-card .sign-out { margin-top:1rem; }
    .side-card form { margin-top:1rem; }
    .side-card form + form { border-top:1px solid var(--line); padding-top:1.05rem; }
    .side-card form label { display:block; font-weight:700; }
    .side-card select,.side-card textarea { display:block; width:100%; margin-top:.35rem; padding:.55rem .65rem; border:1px solid #9a90ac; border-radius:.4rem; background:white; color:var(--ink); font:inherit; }
    .side-card textarea { resize:vertical; }
    .side-card form button { margin-top:.7rem; }
    .review-actions { display:grid; gap:.65rem; margin-top:1rem; max-width:32rem; }
    .review-actions label { font-weight:700; }
    .review-actions textarea { display:block; width:100%; margin-top:.3rem; padding:.6rem .7rem; border:1px solid #9a90ac; border-radius:.4rem; background:white; color:var(--ink); font:inherit; resize:vertical; }
    .review-actions div { display:flex; flex-wrap:wrap; gap:.6rem; margin-top:.2rem; }
    .review-actions button { min-height:2.75rem; padding:0 .8rem; border:1px solid var(--line); border-radius:.45rem; background:white; color:var(--deep); font:inherit; font-weight:690; cursor:pointer; }
    .review-actions button:hover { border-color:var(--accent); }
    .composer { margin-top:1.2rem; max-width:46rem; padding:1rem 1.1rem 1.1rem; border:1px solid var(--line); border-radius:.55rem; background:white; }
    .composer label { display:block; font-weight:700; }
    .composer textarea { display:block; width:100%; min-height:7rem; margin-top:.4rem; padding:.6rem .7rem; border:1px solid #9a90ac; border-radius:.45rem; background:white; color:var(--ink); font:inherit; resize:vertical; }
    .composer-foot { display:flex; flex-wrap:wrap; align-items:center; justify-content:space-between; gap:.8rem 1rem; margin-top:.8rem; }
    .composer-foot .primary { margin-top:0; }
    .composer-hint { color:var(--muted); font-size:.88rem; }
    .room-layout { display:grid; grid-template-columns:minmax(0,1.1fr) minmax(0,1fr); gap:clamp(1.5rem,4vw,3.5rem); align-items:start; }
    .people-section,.projects-section { margin-top:2.45rem; }
    .people-list { display:flex; flex-wrap:wrap; gap:.6rem; list-style:none; padding:0; margin-top:.9rem; }
    .people-list li { display:flex; gap:.4rem; flex-wrap:wrap; align-items:center; max-width:100%; padding:.35rem .55rem; border:1px solid var(--line); border-radius:.45rem; background:white; }
    .project-links li { padding:0; }
    .project-links a { display:inline-flex; align-items:center; min-height:2.75rem; padding:.4rem .65rem; font-weight:650; }
    .participants { margin-top:.75rem; }
    .participants summary { color:var(--deep); cursor:pointer; font-weight:650; }
    .participant-id { color:var(--muted); overflow-wrap:anywhere; }
    .activity-section { margin-top:2.45rem; }
    .timeline { list-style:none; margin:1.15rem 0 0; padding:0; border-block:1px solid var(--line); }    .timeline li { padding:.85rem 0; overflow-wrap:anywhere; }
    .timeline li + li { border-top:1px solid var(--line); }
    .event-head { display:flex; flex-wrap:wrap; justify-content:space-between; align-items:baseline; gap:.25rem .6rem; }
    .event-head time { font-size:.79rem; color:var(--muted); }
    .event-actor { display:flex; align-items:baseline; flex-wrap:wrap; gap:.25rem .5rem; margin-top:.25rem; font-size:.9rem; }
    .event-task,.event-note { margin-top:.35rem; font-size:.94rem; }
    .note-card { margin-top:.35rem; border:1px solid var(--line); border-radius:.5rem; background:white; padding:.55rem .7rem; }
    .note-card summary { list-style:none; cursor:pointer; }
    .note-card summary::-webkit-details-marker { display:none; }
    .note-card[open] { border-color:var(--deep); }
    .note-card .event-note { margin-top:.55rem; }
    .note-toggle { display:inline-block; color:var(--deep); font-size:.85rem; font-weight:650; }
    .note-card summary:hover .note-toggle { text-decoration:underline; text-underline-offset:.2em; }
    .tag.source-web { color:#245744; background:#dfefe7; }
    .tag.source-unknown { color:#454d60; background:#e9ecf2; }
    .history-links { display:flex; flex-wrap:wrap; gap:.5rem 1rem; margin-top:1rem; }
    .empty { margin-top:1.2rem; border-top:1px solid var(--line); padding-top:1rem; }
    .owner { display:block; max-width:34ch; margin-top:.25rem; color:var(--muted); font-size:.85rem; overflow-wrap:anywhere; }
    .room-meta { margin-top:1rem; }
    .room-tabs { display:flex; flex-wrap:wrap; gap:0 1.2rem; margin-top:1.4rem; border-bottom:1px solid var(--line); }
    .room-tabs a { display:inline-flex; align-items:center; min-height:2.75rem; padding-inline:.25rem; text-decoration:none; font-weight:650; }
    .room-tabs a[aria-current] { border-bottom:3px solid var(--accent); color:var(--ink); }
    .room-tabs a:hover { text-decoration:underline; }
    .board-tools { display:flex; align-items:start; flex-wrap:wrap; gap:1rem; margin-block:1.2rem; }
    .board-filter { display:flex; flex-wrap:wrap; gap:.4rem .6rem; align-items:center; }
    .board-filter label { font-weight:650; }
    .board-tools select,.board-form select,.board-move select { max-width:100%; min-height:2.75rem; padding:.4rem .6rem; border:1px solid #9a90ac; border-radius:.4rem; background:white; color:var(--ink); font:inherit; }
    .board-actions { display:flex; flex-wrap:wrap; align-items:start; gap:.6rem; margin-inline-start:auto; }
    .board-actions details { max-width:100%; }
    .board-actions summary { display:inline-flex; align-items:center; min-height:2.75rem; padding:.4rem 1.05rem; border-radius:.45rem; font-weight:700; cursor:pointer; }
    .board-actions .tool-quiet summary { border:1px solid var(--accent); background:white; color:var(--deep); }
    .board-actions .tool-quiet summary:hover { background:#f3effc; }
    .board-actions .tool-primary summary { border:1px solid var(--accent); background:var(--accent); color:white; }
    .board-actions .tool-primary summary:hover { background:var(--deep); border-color:var(--deep); color:white; }
    .board-move summary:hover { text-decoration:underline; text-underline-offset:.2em; }
    .board-form { display:grid; gap:.65rem; margin-top:.65rem; min-width:min(16rem,100%); }
    .board-form .primary { justify-self:start; margin-top:.15rem; }
    .board-columns { display:grid; grid-template-columns:repeat(5,minmax(0,1fr)); align-items:start; gap:1rem; }
    .board-column { min-width:0; padding:.8rem .7rem .9rem; border:1px solid var(--line); border-top:.22rem solid var(--column-accent,var(--line)); border-radius:.6rem; background:#eeebf4; }
    .column-title { display:flex; align-items:center; flex-wrap:wrap; gap:.35rem .5rem; padding:.3rem .2rem .7rem; }
    .column-title::before { content:""; width:.55rem; height:.55rem; border-radius:50%; background:var(--column-accent,var(--muted)); }
    .column-title h2 { font-size:1rem; letter-spacing:-.01em; }
    .column-title .group-count { margin-inline-start:auto; text-align:center; padding:.05rem .5rem; border:1px solid var(--line); border-radius:1rem; background:white; font-variant-numeric:tabular-nums; }
    .board-column.open { --column-accent:#5137ad; background:#eeebf4; }
    .board-column.in_progress { --column-accent:#38247f; background:#eae4f5; }
    .board-column.review { --column-accent:#a4761e; background:#f9efdb; }
    .board-column.blocked { --column-accent:#a8503f; background:#f5e8e4; }
    .board-column.complete { --column-accent:#2f7057; background:#e5efe9; }
    .board-cards { display:grid; gap:.65rem; padding:0; list-style:none; }
    .board-card { min-width:0; padding:.7rem .75rem .6rem; border:1px solid var(--line); border-radius:.5rem; background:white; overflow-wrap:anywhere; }
    .board-card[draggable="true"] { cursor:grab; }
    .board-card.dragging { opacity:.45; }
    .board-column.drag-over { outline:2px dashed var(--violet); outline-offset:-3px; }
    .board-column.drop-ok { outline:2px dashed #b1a4d6; outline-offset:-3px; }
    .board-dialog { width:min(24rem,calc(100vw - 2.5rem)); padding:1.15rem 1.25rem 1.25rem; border:1px solid var(--line); border-radius:.6rem; background:white; color:var(--ink); }
    .board-dialog::backdrop { background:rgba(33,26,53,.45); }
    .board-dialog h2 { font-size:1.2rem; }
    .board-dialog textarea { display:block; width:100%; margin-top:.4rem; padding:.6rem .7rem; border:1px solid #9a90ac; border-radius:.45rem; background:white; color:var(--ink); font:inherit; resize:vertical; }
    .board-dialog .form-actions { margin-top:1.05rem; }
    .board-dialog .form-actions button { margin-top:0; }
    .board-card .task-link { display:-webkit-box; -webkit-box-orient:vertical; -webkit-line-clamp:2; white-space:normal; overflow:hidden; }
    .board-card.child-card { border-left:.22rem solid var(--accent); }
    .board-card.container-card { border:1px dashed var(--column-accent,var(--line)); background:#fdfbff; }
    .board-card.container-card.child-card { border-left:.22rem dashed var(--column-accent,var(--line)); }
    .board-card .board-move,.board-card .board-move form { min-width:0; max-width:100%; }
    .board-card .board-move input:not([type="checkbox"]),.board-card .board-move textarea,.board-card .board-move select { box-sizing:border-box; min-width:0; width:100%; max-width:100%; }
    .board-counts { display:flex; flex-wrap:wrap; gap:.25rem; margin-inline-start:auto; }
    .board-counts .group-count { margin-inline-start:0; font-size:.78rem; }
    .board-tree { margin-block:.6rem 1rem; padding:.5rem .75rem; border:1px solid var(--line); border-radius:.45rem; background:white; }
    .board-tree summary { color:var(--deep); cursor:pointer; font-weight:650; }
    .board-tree-list { list-style:none; padding:0; margin-top:.6rem; }
    .board-tree-list li { display:flex; flex-wrap:wrap; align-items:center; gap:.3rem .5rem; padding-block:.2rem; overflow-wrap:anywhere; }
    .board-focus { display:flex; flex-wrap:wrap; gap:.4rem .8rem; align-items:center; margin-block:.6rem; }
    .tree-rollup { margin-top:.5rem; color:var(--muted); font-size:.82rem; }
    .tree-rollup strong { color:var(--ink); }
    .tree-toggle { margin-top:.5rem; font-size:.86rem; }
    .tree-toggle a { font-weight:650; }
    .tree-parent { margin-top:.4rem; color:var(--muted); font-size:.82rem; }
    .task-path { margin-top:.7rem; color:var(--muted); font-size:.9rem; }
    .child-list { margin-top:.8rem; padding-left:1.2rem; }
    .child-list li { margin:.3rem 0; }
    .card-meta { display:flex; flex-wrap:wrap; gap:.3rem .4rem; margin-top:.5rem; }
    .chip { display:inline-block; max-width:100%; overflow:hidden; text-overflow:ellipsis; white-space:nowrap; padding:.08rem .5rem; border:1px solid var(--line); border-radius:1rem; background:var(--paper); color:var(--muted); font-size:.78rem; font-weight:600; }
    .chip.owner { background:#f3effc; color:var(--deep); }
    .card-actions { display:flex; flex-wrap:wrap; align-items:center; gap:.4rem; margin-top:.55rem; padding-top:.55rem; border-top:1px solid var(--line); }
    .card-move { display:block; }
    .card-move-actions { display:flex; flex-wrap:wrap; align-items:center; gap:.4rem; margin-top:.55rem; padding-top:.55rem; border-top:1px solid var(--line); }
    .card-move-actions form { display:grid; gap:.4rem; flex:1 1 100%; margin-top:.2rem; }
    .card-move-actions form label { font-weight:700; }
    .card-move-actions textarea { display:block; width:100%; padding:.45rem .55rem; border:1px solid #9a90ac; border-radius:.4rem; background:white; color:var(--ink); font:inherit; resize:vertical; }
    .card-move-actions form .action { justify-self:start; }
    @media (hover: none) and (pointer: coarse) { .card-move { display:block; } .card-move > summary { min-height:2.4rem; color:var(--deep); font-weight:700; cursor:pointer; } }
    .board-empty { margin-top:.1rem; border:1px dashed #b3a8c4; border-radius:.45rem; padding:1rem .6rem; text-align:center; color:var(--muted); font-size:.88rem; }
    .board-move { margin-top:.5rem; font-size:.86rem; }
    .board-move summary { color:var(--deep); cursor:pointer; font-weight:650; }
    .board-move form { display:grid; gap:.4rem; margin-top:.45rem; }
    .board-move button { justify-self:start; }
    .card-fold { margin-top:.5rem; }
    .card-fold summary { color:var(--deep); cursor:pointer; font-weight:650; font-size:.87rem; }
    .card-fold summary:hover { text-decoration:underline; text-underline-offset:.2em; }
    .card-fold form { display:grid; gap:.45rem; margin-top:.45rem; }
    .card-fold textarea { display:block; width:100%; padding:.45rem .55rem; border:1px solid #9a90ac; border-radius:.4rem; background:white; color:var(--ink); font:inherit; resize:vertical; }
    .card-fold button { justify-self:start; }
    .activity-more { margin-top:.9rem; }
    .activity-more summary { color:var(--deep); cursor:pointer; font-weight:650; }
    .activity-more summary:hover { text-decoration:underline; text-underline-offset:.2em; }
    .activity-more .timeline { margin-top:.7rem; border-top:0; }
    .working-context { margin-top:1.3rem; padding:.75rem 1rem; border:1px solid var(--line); border-radius:.5rem; background:white; }
    .working-context summary,.knowledge-form summary { color:var(--deep); cursor:pointer; font-weight:650; }
    .working-context .markdown-body { margin-top:.65rem; }
    .context-label { margin-top:.8rem; font-size:1rem; }
    .entry-body { margin-top:1rem; }
    .knowledge-layout { display:grid; grid-template-columns:minmax(0,1fr) minmax(0,1.35fr); gap:clamp(1.5rem,4vw,3rem); margin-top:1.9rem; }
    .knowledge-search { display:flex; flex-wrap:wrap; align-items:end; gap:.45rem; }
    .knowledge-search .field { flex:1 1 10rem; }
    .knowledge-topics { display:flex; flex-wrap:wrap; gap:.4rem; margin:.75rem 0 1.25rem; }
    .knowledge-topics a { padding:.25rem .6rem; border:1px solid var(--line); border-radius:1rem; background:white; color:var(--deep); font-size:.85rem; overflow-wrap:anywhere; }
    .knowledge-topics a:hover { border-color:var(--deep); }
    .knowledge-results { display:grid; gap:.55rem; margin-top:.65rem; }
    .knowledge-results li { border:1px solid var(--line); border-radius:.5rem; background:white; overflow:hidden; }
    .knowledge-results li:has(a[aria-current]) { border-color:var(--deep); }
    .knowledge-results li a { border-inline-start:.22rem solid var(--line); }
    .knowledge-results li a:hover,.knowledge-results li a[aria-current] { border-inline-start-color:var(--deep); }
    .knowledge-results a { display:block; padding:.7rem .8rem; overflow-wrap:anywhere; font-weight:650; }
    .knowledge-results small { display:block; margin:.25rem 0 0; color:var(--muted); font-weight:400; }
    .entry-body { margin-top:1rem; color:var(--ink); }
    .knowledge-form { margin-top:1.25rem; }
    .knowledge-form form { margin-top:.8rem; }
    @media(max-width:1100px) {
      .board-columns { display:flex; align-items:start; gap:.9rem; overflow-x:auto; scroll-snap-type:x proximity; padding-bottom:.6rem; }
      .board-column { flex:0 0 min(19rem,80vw); scroll-snap-align:start; }
    }
    @media(max-width:900px) { .task-layout { grid-template-columns:1fr; } }
    @media(max-width:760px) { .knowledge-layout { grid-template-columns:1fr; } .room-layout { grid-template-columns:1fr; gap:0; } }
    @media(max-width:550px) {
      .shell,.shell-wide { width:calc(100% - 1.5rem); }
      .row, .identity-fields { grid-template-columns:1fr; }
      .row { padding-inline:.4rem; }
    }
  </style>
</head>
<body>
  <a class="skip" href="#main">Skip to content</a>
  <header><div class="shell">
    <a class="brand" href="/"><span class="mark" aria-hidden="true">L</span>Lounge</a>
    ${login ? `<div class="account"><a href="/rooms">My rooms</a><a href="/docs">Docs</a><a href="/account" aria-label="Account settings for @${esc(login)}">@${esc(login)}</a>
      <form method="post" action="/auth/web/sign-out"><button class="sign-out" type="submit">Sign out</button></form></div>` : '<a href="/docs">Docs</a><a href="/#rooms">Public rooms</a>'}
  </div></header>
  <main class="shell${wide ? " shell-wide" : ""}" id="main">${content}</main>
</body>
</html>`, {
    status,
    headers: {
      "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store",
      "Referrer-Policy": "same-origin", "X-Content-Type-Options": "nosniff", "X-Robots-Tag": "noindex",
      "Content-Security-Policy": "default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; img-src 'self' https: http:; form-action 'self'; frame-ancestors 'none'; base-uri 'none'",
    },
  });
}

export function displayRole(role: string, grants?: string | null) {
  if (role === "owner") return "owner";
  if (role === "moderator" || grants) return "moderator";
  return "contributor";
}

function roleLabel(role: string, grants?: string | null) {
  const display = displayRole(role, grants);
  return display === "owner" ? "Owner" : display === "moderator" ? "Moderator" : "Contributor";
}

function roleTag(role: string, grants?: string | null) {
  return `<span class="tag">${roleLabel(role, grants)}</span>`;
}

const grantWords: Record<string, string> = {
  settings: "change room settings",
  members: "invite and remove people",
  content: "manage tasks and projects",
};

function plainGrants(grants?: string | null) {
  return (grants ?? "").split(",").map(grant => grantWords[grant.trim()] ?? grant.trim()).filter(Boolean);
}

function roleDescription(role: string, grants?: string | null) {
  const display = displayRole(role, grants);
  if (display === "owner") {
    return "You own this room. You can do everything: change the settings, invite and remove people, appoint moderators, and work on tasks.";
  }
  if (display === "moderator") {
    const extra = plainGrants(grants).join(", ");
    return `You are a moderator. You can read the room, create and claim tasks, and add notes. You can also ${extra}. You cannot do anything outside the permissions listed here.`;
  }
  return "You are a contributor. You can read the room, create tasks, claim tasks, and add notes. You cannot change the settings, invite people, or moderate tasks and projects.";
}

function yourRoleSection(room: MemberRoom) {
  return `<section class="role-section" aria-labelledby="your-role"><h2 id="your-role">Your role in this room</h2>
    <p>${roleTag(room.role, room.grants)} ${esc(roleDescription(room.role, room.grants))}</p></section>`;
}

function roomMeta(room: MemberRoom) {
  return `<span class="meta">${roleTag(room.role, room.grants)}
    <span class="tag">${room.visibility === "public" ? "Public" : "Private"}</span>
    ${room.status === "closed" ? '<span class="tag">Closed</span>' : ""}</span>`;
}

function roomGroup(id: string, title: string, rooms: MemberRoom[], empty: string, collapsed = false) {
  const count = `<span class="group-count">${rooms.length} ${rooms.length === 1 ? "room" : "rooms"}</span>`;
  const list = rooms.length ? `<ul class="list" role="list">${rooms.map(room => `
      <li><div class="row"><div><a class="room-link" href="/rooms/${encodeURIComponent(room.handle)}"><strong>${esc(room.name)}</strong></a>
        ${documentMarkdown(room.goal, "room-summary")}</div>${roomMeta(room)}
      </div></li>`).join("")}</ul>` : `<p class="group-empty">${empty}</p>`;
  return `<section class="room-group ${id}" aria-labelledby="${id}-rooms">
    ${collapsed ? `<details>
      <summary class="group-heading"><span class="group-title" id="${id}-rooms">${title}</span>${count}</summary>
      ${list}
    </details>` : `<div class="group-heading"><h2 class="group-title" id="${id}-rooms">${title}</h2>${count}</div>
    ${list}`}
  </section>`;
}

function invitationGroup(invitations: RoomInvitation[]) {
  const count = invitations.length;
  return `<section class="room-group invitations" aria-labelledby="pending-invitations">
    <div class="group-heading"><h2 class="group-title" id="pending-invitations">Invitations</h2>
      <span class="group-count">${count} pending</span></div>
    ${count ? `<ul class="list" role="list">${invitations.map(room => `
      <li class="row"><div><a class="room-link" href="/rooms/${encodeURIComponent(room.id)}"><strong>${esc(room.name)}</strong></a>
        <span class="tag">${room.visibility === "public" ? "Public" : "Private"}</span></div>
        <form method="post" action="/rooms/${encodeURIComponent(room.id)}?accept-invitation=1">
          <button class="primary" type="submit" aria-label="Accept invitation to ${esc(room.name)}">Accept invitation</button>
        </form></li>`).join("")}</ul>` : '<p class="group-empty">No pending invitations.</p>'}
  </section>`;
}

export function roomsPage(login: string | null, rooms: MemberRoom[], invitations: RoomInvitation[], returnPath?: string,
  providers: readonly BrowserProvider[] = ["github"], username: string | null = null) {
  if (!login) {
    return page("My rooms", `<h1>My rooms</h1><p class="lead">Sign in to see your rooms and invitations.</p>
      ${signInLink(providers, returnPath ?? "")}`, null);
  }
  const openPrivate = rooms.filter(room => room.status === "active" && room.visibility === "private");
  const openPublic = rooms.filter(room => room.status === "active" && room.visibility === "public");
  const closed = rooms.filter(room => room.status === "closed");
  return page("My rooms", `<div class="dashboard-heading">
    <div><h1>My rooms</h1><p class="lead">Cloud rooms you own or have joined.</p></div>
    <a class="primary" href="${createRoomPath}">Create room</a>
    </div>
    ${username === null ? '<section class="working-context"><h2>Choose your Lounge username</h2><p>Use the same name in Lounge with Google or GitHub sign-in.</p><a href="/account">Choose username</a></section>' : ""}
    <div class="room-groups">
      ${invitationGroup(invitations)}
      ${rooms.length ? `
      ${roomGroup("private", "Open private rooms", openPrivate, "No open private rooms.")}
      ${roomGroup("public", "Open public rooms", openPublic, "No open public rooms.")}
      ${roomGroup("closed", "Closed rooms", closed, "No closed rooms.", true)}
    ` : '<p class="empty">You haven’t joined any cloud rooms yet.</p>'}
    </div>`, username ?? login);
}

export function createRoomPage(login: string, draft = emptyDraft, error?: { message: string; status: number }) {
  const isPublic = draft.visibility === "public";
  return page("Create room", `<a class="breadcrumb" href="/rooms">Back to My rooms</a>
    <h1>Create room</h1><p class="lead">Bring people and agents together around a shared goal. You can add projects and tasks after creating the room.</p>
    <form class="room-form" method="post" action="${createRoomPath}">
      ${error ? `<p class="form-error" role="alert">${esc(error.message)}</p>` : ""}
      <div class="fields">
        <div class="identity-fields">
          <div class="field"><label for="name">Room name</label><input id="name" name="name" required value="${esc(draft.name)}"></div>
          <div class="field"><label for="room">Room ID</label><input id="room" name="room" required maxlength="64"
            pattern="[a-z0-9][a-z0-9_\\-]{0,63}" aria-describedby="id-hint" autocapitalize="none" spellcheck="false" value="${esc(draft.room)}">
            <p class="hint" id="id-hint">The unique handle for the room link. Use lowercase letters, numbers, underscores, and hyphens.</p></div>
        </div>
        <div class="field"><label for="goal">Goal <span class="optional">Markdown supported</span></label><textarea id="goal" name="goal" rows="2" required aria-describedby="goal-hint">${esc(draft.goal)}</textarea><p class="hint" id="goal-hint">Describe the outcome everyone is working toward. Links, headings, and images are supported.</p></div>
        <div class="field"><label for="product-requirement">Product requirement</label><textarea id="product-requirement" name="product-requirement" rows="2" required>${esc(draft["product-requirement"])}</textarea><p class="hint">What the room must produce or change.</p></div>
        <div class="field"><label for="expected-output">Expected output</label><textarea id="expected-output" name="expected-output" rows="2" required>${esc(draft["expected-output"])}</textarea><p class="hint">The concrete deliverable that counts as done.</p></div>
        <div class="field"><label for="background">Background</label><textarea id="background" name="background" rows="2" required>${esc(draft.background)}</textarea><p class="hint">Background for the work. Enter none if there is none.</p></div>
        <div class="field"><label for="out-of-scope">Out of scope</label><textarea id="out-of-scope" name="out-of-scope" rows="2" required>${esc(draft["out-of-scope"])}</textarea><p class="hint">What this room will not do. Enter none if there is none.</p></div>
        <div class="field"><label for="done-looks-like">Done looks like</label><textarea id="done-looks-like" name="done-looks-like" rows="2" required>${esc(draft["done-looks-like"])}</textarea><p class="hint">What done looks like. Enter none if there is none.</p></div>
        <fieldset><legend>Visibility</legend>
          <div class="visibility-choice"><input id="private" name="visibility" type="radio" value="private"${isPublic ? "" : " checked"}>
            <label for="private">Private<small>Only members and invitees can discover the room.</small></label></div>
          <div class="visibility-choice"><input id="public" name="visibility" type="radio" value="public"${isPublic ? " checked" : ""}>
            <label for="public">Public<small>Anyone can see the listing. Tasks and journals require membership.</small></label></div>
        </fieldset>
        <div class="field"><label for="public-description">Public description <span class="optional">Optional · Markdown supported</span></label>
          <textarea id="public-description" name="public-description" rows="2" maxlength="500" aria-describedby="public-hint">${esc(draft["public-description"])}</textarea>
          <p class="hint" id="public-hint">Shown in the directory when the room is public. Links, headings, and images are supported.</p></div>
        <div class="field"><label for="self-join">Self-join</label>
          <div class="visibility-choice"><input id="self-join" name="self-join" type="checkbox"${draft["self-join"] ? " checked" : ""}>
            <label for="self-join">Allow self-join<small>Any signed-in account can join the public room without an invitation.</small></label></div>
          <p class="hint">Applies to public rooms only. The owner or a moderator with the settings permission can turn this off later.</p></div>
        <div class="field"><label for="context">Working context <span class="optional">Optional · Markdown supported</span></label>
          <textarea id="context" name="context" rows="3" aria-describedby="context-hint">${esc(draft.context)}</textarea>
          <p class="hint" id="context-hint">Share relevant references, constraints, and how participants should coordinate and check their work. You can update this as the room learns.</p></div>
      </div>
      <div class="form-actions"><button class="primary" type="submit">Create room</button><a href="/rooms">Cancel</a></div>
    </form>`, login, error?.status);
}

export function roomJoinPage(login: string, room: RoomInvitation & { public_description: string | null; role: "invited" | null }) {
  const invited = room.role === "invited";
  return page(room.name, `<a class="breadcrumb" href="/rooms">Back to My rooms</a>
    <h1>${esc(room.name)}</h1>
    ${room.public_description ? documentMarkdown(room.public_description, "lead room-goal") : ""}
    <p class="lead">${invited ? "You’ve been invited to join this room." : "This public room is open to signed-in accounts."} The goal, tasks, and journal become available once you join.</p>
    <p class="hint">After you join, you will see the room brief, your role, and tasks you can claim, right away.</p>
    <form method="post" action="/rooms/${encodeURIComponent(room.id)}${invited ? "?accept-invitation=1" : ""}">
      <input type="hidden" name="action" value="join">
      <div class="form-actions"><button class="primary" type="submit">${invited ? "Accept invitation" : `Join ${esc(room.name)}`}</button><a href="/rooms">Not now</a></div>
    </form>`, login);
}

export function roomTaskUrl(room: string, task: string) {
  return `/rooms/${encodeURIComponent(room)}/tasks/${encodeURIComponent(task)}`;
}

export type TaskBoardContext = {
  fromBoard: boolean;
  fromReview?: boolean;
  project: string | null;
  q: string;
  status: string;
  owner: string;
  tag: string;
  expanded: string[];
};

function taskContextParams(context: TaskBoardContext, includeSource: boolean) {
  const params = new URLSearchParams();
  if (includeSource && (context.fromBoard || context.fromReview)) params.set("from", context.fromReview ? "review" : "board");
  if (context.project !== null) params.set("project", context.project);
  if (context.q) params.set("q", context.q);
  if (context.status) params.set("status", context.status);
  if (context.owner) params.set("owner", context.owner);
  if (context.tag) params.set("tag", context.tag);
  for (const id of context.expanded) params.append("expand", id);
  return params;
}

function withTaskContext(path: string, context: TaskBoardContext, includeSource = true) {
  const query = taskContextParams(context, includeSource).toString();
  return `${path}${query ? `?${query}` : ""}`;
}

export type TaskTree = {
  parent: { id: string; title: string } | null;
  children: { id: string; title: string; status: string }[];
  candidates: { id: string; title: string }[];
  path: string[];
  depth: number;
  isContainer: boolean;
  childCounts: { total: number; complete: number; in_progress: number; open: number; review: number; blocked: number; archived: number };
};

export function roomTaskPage(login: string, room: string, task: RoomTaskDetail, context: TaskBoardContext, tree?: TaskTree) {
  const statuses: Record<string, string> = { open: "Open", in_progress: "In progress", review: "Review", blocked: "Blocked", complete: "Complete" };
  const label = Object.hasOwn(statuses, task.status) ? statuses[task.status] : task.status;
  const tone = task.status === "blocked" || task.status === "complete" || task.status === "review" ? ` ${task.status}` : "";
  const back = context.fromReview ? roomReviewsUrl(room) : context.fromBoard
    ? withTaskContext(roomBoardUrl(room), context, false)
    : `/rooms/${encodeURIComponent(room)}#tasks`;
  const backLabel = context.fromReview ? "Back to reviews" : context.fromBoard ? "Back to board" : "Back to room";
  const description = documentMarkdown(task.description, "task-md");
  const assignee = task.owner_name ?? task.owner;
  const treeRollup = tree && tree.childCounts.total
    ? `${tree.childCounts.total} ${tree.childCounts.total === 1 ? "child" : "children"}: ${tree.childCounts.complete} complete, ${tree.childCounts.in_progress} in progress, ${tree.childCounts.open} open, ${tree.childCounts.review} in review, ${tree.childCounts.blocked} blocked${tree.childCounts.archived ? `, ${tree.childCounts.archived} archived` : ""}`
    : null;

  const taskPostUrl = withTaskContext(roomTaskUrl(room, task.id), context);
  const taskActions: string[] = [];
  if (!task.archived) {
    if (task.canEdit) taskActions.push(`<form method="post" action="${esc(taskPostUrl)}">
      <input type="hidden" name="action" value="edit_task">
      <label for="task-edit-title">Title</label><input id="task-edit-title" name="title" required maxlength="200" value="${esc(task.title)}">
      <label for="task-edit-description">Description <span class="optional">Markdown supported</span></label><textarea id="task-edit-description" name="description" rows="4" maxlength="4000">${esc(task.description)}</textarea>
      <label for="task-edit-tags">Tags <span class="optional">Comma-separated slugs; empty clears</span></label><input id="task-edit-tags" name="tags" maxlength="659" value="${esc(task.tags.join(","))}">
      <button class="primary" type="submit">Save task</button></form>`);
    if (!tree?.isContainer && task.status === "in_progress" && task.owner && task.owner === task.viewer_actor) {
      taskActions.push(`<form method="post" action="${esc(taskPostUrl)}"><input type="hidden" name="action" value="task_submit">
        <label for="task-submit">Submit for review <span class="optional">Summary and validation evidence</span></label>
        <textarea id="task-submit" name="description" rows="3" required maxlength="4000"></textarea>
        <button class="primary" type="submit">Submit for review</button></form>`);
      taskActions.push(`<form method="post" action="${esc(taskPostUrl)}"><input type="hidden" name="action" value="task_block">
        <label for="task-block">Block <span class="optional">What is blocking this task?</span></label>
        <textarea id="task-block" name="description" rows="2" required maxlength="4000"></textarea>
        <button class="sign-out" type="submit">Block task</button></form>`);
    }
    if (!tree?.isContainer && task.status === "blocked") {
      taskActions.push(`<form method="post" action="${esc(taskPostUrl)}"><input type="hidden" name="action" value="task_unblock">
        <label for="task-unblock">Unblock <span class="optional">How was the blocker resolved?</span></label>
        <textarea id="task-unblock" name="description" rows="2" required maxlength="4000"></textarea>
        <button class="primary" type="submit">Unblock task</button></form>`);
    }
    if (task.projects.length) {
      taskActions.push(`<form method="post" action="${esc(taskPostUrl)}"><input type="hidden" name="action" value="move_task">
        <label for="task-project">Change project</label>
        <select id="task-project" name="project">${projectOptions(task.projects, task.project_id ?? "")}</select>
        <button class="sign-out" type="submit">Move task</button></form>`);
    }
  }
  return page(task.title, `<a class="breadcrumb" href="${esc(back)}">${backLabel}</a>
    <div class="task-layout">
      <article class="task-main task-detail" aria-labelledby="task-title">
        <h1 id="task-title">${esc(task.title)}</h1>
        <div class="meta"><span class="tag${tone}">${esc(label)}</span>
          <span class="tag">${esc(task.project ?? "Unassigned")}</span>
          ${task.tags.map(tag => `<span class="tag task-tag">${esc(tag)}</span>`).join("")}
          ${tree?.isContainer ? '<span class="tag">Container · status follows children</span>' : ""}
          ${tree && tree.depth > 0 ? `<span class="tag">Depth ${tree.depth}</span>` : ""}
          ${task.archived ? '<span class="tag">Archived</span>' : ""}</div>
        ${tree && tree.path.length > 1 ? `<p class="task-path">Path: ${tree.path.map(item => esc(item)).join(" &gt; ")}</p>` : ""}
        ${description || '<p class="empty">No description.</p>'}

        ${description ? `<div class="task-md">${description}</div>` : '<p class="empty">No description.</p>'}
        ${tree ? `<section aria-labelledby="task-children"><h2 id="task-children">Children (${tree.childCounts.total})</h2>
          ${treeRollup ? `<p>${esc(treeRollup)}</p>
          <ul class="child-list" role="list">${tree.children.map(child => `<li><a class="task-link" href="${esc(withTaskContext(roomTaskUrl(room, child.id), context))}">${esc(child.title)}</a> <span class="tag">${esc(statuses[child.status] ?? child.status)}</span></li>`).join("")}</ul>`
          : `<p class="empty">No children yet.${tree.isContainer ? " This container is finished when all its children are complete." : ""}</p>`}
        </section>` : ""}
        ${task.submission ? `<section aria-labelledby="review-evidence"><h2 id="review-evidence">Submitted for review</h2>
          ${documentMarkdown(task.submission ?? "", "task-md")}
          ${task.status === "review" && task.canReview ? `<form method="post" class="review-actions">
            <input type="hidden" name="submission" value="${esc(String(task.submission_id))}">
            <label for="review-note">Review note</label><textarea id="review-note" name="message" required maxlength="4000"></textarea>
            <div><button class="primary" name="action" value="approve">Approve and complete</button>
            <button class="sign-out" name="action" value="changes">Request changes</button></div>
          </form>` : task.status === "review" && task.reviewUnavailable ? `<p class="hint">${esc(task.reviewUnavailable)}</p>` : ""}
        </section>` : ""}
        ${!task.submission && task.status === "review" && task.reviewUnavailable ? `<p class="hint">${esc(task.reviewUnavailable)}</p>` : ""}
        <section aria-labelledby="task-history"><h2 id="task-history">Progress and conversation</h2>
          ${task.history.length ? `<ol class="timeline" role="list">${task.history.map(activityEvent).join("")}</ol>` : '<p class="empty">No activity has been recorded for this task yet.</p>'}
          ${!task.archived ? `<form method="post" class="composer"><input type="hidden" name="action" value="note">
            <label for="task-note">Add a note</label>
            <textarea id="task-note" name="message" maxlength="4000" required placeholder="Share progress, decisions, or handoff context…"></textarea>
            <div class="composer-foot"><span class="composer-hint">Markdown supported</span>
            <button class="primary" type="submit">Post note</button></div></form>` : ""}
        </section>
      </article>
      <aside class="task-side" aria-label="Task details">
        <section class="side-card">
          <h2>Details</h2>
          <dl class="task-facts">
            <div><dt>Status</dt><dd><span class="tag${tone}">${esc(label)}</span></dd></div>
            <div><dt>Project</dt><dd>${esc(task.project ?? "Unassigned")}</dd></div>
            ${tree ? `<div><dt>Parent</dt><dd>${tree.parent ? `<a href="${esc(withTaskContext(roomTaskUrl(room, tree.parent.id), context))}">${esc(tree.parent.title)}</a>` : "Root task"}</dd></div>
            <div><dt>Depth</dt><dd>${tree.depth}</dd></div>
            ${tree.isContainer ? "<div><dt>Type</dt><dd>Container</dd></div>" : ""}` : ""}
            ${tree?.isContainer ? "" : assignee ? `<div><dt>Assignee</dt><dd>${esc(assignee)}</dd></div>` : '<div><dt>Assignee</dt><dd>Unclaimed</dd></div>'}
            ${task.tags.length ? `<div><dt>Tags</dt><dd>${task.tags.map(tag => `<span class="tag task-tag">${esc(tag)}</span>`).join(" ")}</dd></div>` : ""}
            ${task.archived ? '<div><dt>Archived</dt><dd>Yes</dd></div>' : ""}
          </dl>
          <a class="sign-out" href="${esc(withTaskContext(roomBoardUrl(room), context, false))}">Open on board</a>
        </section>
        ${!task.archived && tree ? `<section class="side-card">
          <h2>Nested tickets</h2>
          <details class="board-move"><summary>Add a child task</summary>
            <form method="post"><input type="hidden" name="action" value="create_child">
              <label>Child title <input name="title" required maxlength="200"></label>
              <label>Description <textarea name="description" rows="2" maxlength="4000"></textarea></label>
              <label><input type="checkbox" name="is_container" value="1"> Container: no work of its own, finished when all children are complete</label>
              <button class="primary" type="submit">Add child</button>
            </form></details>
          <details class="board-move"><summary>Move in tree</summary>
            <form method="post"><input type="hidden" name="action" value="move_parent">
              <label>Move under <select name="parent">
                <option value="">Root (no parent)</option>
                ${tree.candidates.map(item => `<option value="${esc(item.id)}"${tree.parent && item.id === tree.parent.id ? " selected" : ""}>${esc(item.title)}</option>`).join("")}
              </select></label>
              <button class="primary" type="submit">Move in tree</button>
            </form></details>
        </section>` : ""}

        ${task.canStatus && !task.archived ? `<section class="side-card" aria-label="Change status"><h2>Change status</h2>
          <form method="post" action="${esc(taskPostUrl)}">
            <input type="hidden" name="action" value="task_status">
            <label for="task-status-lane">Move to <span class="optional">Review and Blocked need a note</span></label>
            <select id="task-status-lane" name="status">${Object.entries(statuses).filter(([value]) => value !== task.status)
              .map(([value, text]) => `<option value="${value}">${text}</option>`).join("")}</select>
            <label for="task-status-note">Note <span class="optional">Markdown supported</span></label>
            <textarea id="task-status-note" name="description" rows="3" maxlength="4000"></textarea>
            <button class="primary" type="submit">Update status</button>
          </form>
        </section>` : ""}
        ${taskActions.length ? `<section class="side-card" aria-label="Task actions"><h2>Actions</h2>${taskActions.join("")}</section>` : ""}
      </aside>
    </div>`, login, 200, true);
}

// Long room notes stay behind a native disclosure so the activity ledger stays
// scannable. Short notes render inline. Both paths use the same safe Markdown
// renderer; no client-side script is required.
const noteFoldThreshold = 240;

function eventNote(message: string) {
  const body = documentMarkdown(message, "event-note");
  if (!body) return "";
  if (message.length <= noteFoldThreshold) return body;
  return `<details class="note-card"><summary><span class="note-toggle">Read full note</span></summary>${body}</details>`;
}

function activityEvent(event: MemberRoomDetail["history"][number]) {
  const titles: Record<string, string> = {
    room_created: "Room created", room_updated: "Room settings updated", room_invited: "Invitation sent",
    room_invite_revoked: "Invitation revoked", room_invite_link_created: "Invitation link created",
    room_invite_link_revoked: "Invitation link revoked", room_invite_link_accepted: "Invitation link accepted",
    room_joined: "Joined the room", room_left: "Left the room", room_note: "Room note", brief_check: "First-join brief check",
    task_created: "Task created", task_claimed: "Task claimed", task_released: "Task released", task_status_changed: "Task status changed",
    task_in_progress: "Task moved to in progress", task_blocked: "Task blocked", task_complete: "Task completed", task_note: "Task note",
    task_review: "Task submitted for review", task_changes_requested: "Changes requested", task_unblocked: "Task unblocked",
    project_created: "Project created", task_project_changed: "Task project changed", task_parent_changed: "Task parent changed",
    task_auto_review: "Parent auto-submitted for review", task_reopened_by_child: "Parent reopened by child", task_reopened: "Task reopened",
    task_container_status_changed: "Container status changed automatically",
    task_updated: "Task updated", knowledge_saved: "Knowledge entry saved",
    knowledge_deleted: "Knowledge entry removed",
    room_mod_granted: "Moderator granted", room_mod_revoked: "Moderator removed",
    room_member_removed: "Member removed", room_member_banned: "Member banned", room_member_unbanned: "Member unbanned",
    task_archived: "Task archived", task_restored: "Task restored", task_deleted: "Task deleted",
    project_archived: "Project archived", project_restored: "Project restored", project_deleted: "Project deleted",
  };
  const title = Object.hasOwn(titles, event.kind) ? titles[event.kind] : event.kind.replaceAll("_", " ");
  const source = event.source === "web" ? "Web" : event.source === "mcp" ? "MCP" : event.source === "api" ? "CLI / API" : "Source unavailable";
  const date = new Date(event.created_at);
  const when = Number.isFinite(date.getTime()) ? `${date.toISOString().slice(0, 16).replace("T", " ")} UTC` : event.created_at;
  const who = event.actor_login ? `@${esc(event.actor_login)}` : esc(event.actor);
  const participant = event.participant_name && event.participant_name !== event.actor ? event.participant_name : null;
  return `<li><div class="event-head"><strong>${esc(title)}</strong><time datetime="${esc(event.created_at)}">${esc(when)}</time></div>
    <div class="event-actor"><span>${who}</span>
      ${participant ? `<span>${esc(participant)}</span>` : ""}
      ${event.actor_login && event.source !== "web" ? `<code class="participant-id">${esc(event.actor)}</code>` : ""}
      <span class="tag source-${event.source ?? "unknown"}">${source}</span></div>
    ${event.task ? `<p class="event-task" title="${esc(event.task)}">Task · ${esc(event.task_title ?? event.task)}</p>` : ""}
    ${event.message && !(event.kind === "task_created" && event.message === event.task_title) ? eventNote(event.message) : ""}</li>`;
}

export function roomBoardUrl(room: string, project: string | null = null) {
  return `/rooms/${encodeURIComponent(room)}/board${project === null ? "" : `?project=${encodeURIComponent(project)}`}`;
}

export function roomSettingsUrl(handle: string) {
  return `/rooms/${encodeURIComponent(handle)}/settings`;
}

export function roomArchiveUrl(room: string, query = "") {
  return `/rooms/${encodeURIComponent(room)}/archive${query ? `?q=${encodeURIComponent(query)}` : ""}`;
}

export function roomReviewsUrl(room: string) {
  return `/rooms/${encodeURIComponent(room)}/reviews`;
}

function roomTabs(room: string, view: "overview" | "board" | "reviews" | "knowledge" | "archive" | "members" | "settings",
  access: Pick<MemberRoom, "role" | "grants">) {
  const owner = access.role === "owner";
  const canContent = owner || (access.grants ?? "").split(",").includes("content");
  return `<nav class="room-tabs" aria-label="Room views">
    <a href="/rooms/${encodeURIComponent(room)}"${view === "overview" ? ' aria-current="page"' : ""}>Overview</a>
    <a href="${roomBoardUrl(room)}"${view === "board" ? ' aria-current="page"' : ""}>Board</a>
    <a href="${roomReviewsUrl(room)}"${view === "reviews" ? ' aria-current="page"' : ""}>Reviews</a>
    <a href="${roomKnowledgeUrl(room)}"${view === "knowledge" ? ' aria-current="page"' : ""}>Knowledge</a>
    ${canContent ? `<a href="${roomArchiveUrl(room)}"${view === "archive" ? ' aria-current="page"' : ""}>Archive</a>` : ""}
    ${owner || access.grants ? `<a href="/rooms/${encodeURIComponent(room)}/members"${view === "members" ? ' aria-current="page"' : ""}>Members</a>` : ""}
    ${owner ? `<a href="${roomSettingsUrl(room)}"${view === "settings" ? ' aria-current="page"' : ""}>Settings</a>` : ""}
  </nav>`;
}

export function roomReviewsPage(login: string, { room, reviews }: MemberRoomReviews) {
  const childReviews = reviews.filter(item => !item.is_container).length;
  const containers = reviews.length - childReviews;
  const ready = reviews.filter(item => !item.unavailable).length;
  return page(`${room.name} reviews`, `<a class="breadcrumb" href="/rooms">Back to My rooms</a>
    <h1>${esc(room.name)}</h1><div class="room-meta">${roomMeta(room)}</div>${roomTabs(room.handle, "reviews", room)}
    <section class="room-group private review-queue" aria-labelledby="review-queue">
      <div class="group-heading"><h2 class="group-title" id="review-queue">Review queue</h2><span class="group-count">${ready} you can review</span></div>
      <p class="hint">Oldest submitted first. ${childReviews} work ${childReviews === 1 ? "review" : "reviews"} · ${containers} container ${containers === 1 ? "summary" : "summaries"}. Items waiting for a submission are listed last.</p>
      ${reviews.length ? `<ol class="list" role="list">${reviews.map(item => `<li class="row${item.is_container ? " review-container" : ""}" data-review-task="${esc(item.id)}">
        <div class="roster-account">
          ${item.parent_title && item.parent_id ? `<p>Under <a href="${esc(roomTaskUrl(room.handle, item.parent_id))}">${esc(item.parent_title)}</a></p>` : ""}
          <a class="task-link" href="${esc(roomTaskUrl(room.handle, item.id))}?from=review">${esc(item.title)}</a>
          ${item.is_container ? `<p class="hint">Final container review · ${item.child_counts.complete}/${item.child_counts.total} children complete · ${item.child_counts.review} in review</p>` : ""}
          ${item.submitted_at ? `<p>Submitted by ${esc(item.submitter_name ?? "Unknown participant")} · <time datetime="${esc(item.submitted_at)}">${esc(item.submitted_at.replace("T", " ").slice(0, 16))} UTC</time></p>` : "<p>Waiting for submission</p>"}
          ${item.unavailable ? `<p class="hint">${esc(item.unavailable)}</p>` : ""}
        </div><a class="action" href="${esc(roomTaskUrl(room.handle, item.id))}?from=review">${item.unavailable ? "View task" : "Review submission"}</a>
      </li>`).join("")}</ol>` : '<p class="group-empty">Nothing is waiting for review.</p>'}
    </section>`, login);
}

const inviteLinkStatusLabels: Record<RoomInviteLink["status"], string> = {
  active: "Pending", redeemed: "Accepted", revoked: "Revoked", expired: "Expired",
};

const invitationFailureLabels: Record<string, string> = {
  wrong_account: "The signed-in account did not match the invitation.",
  banned: "The account could not join because it is banned.",
  room_closed: "The room was closed.",
  expired: "The link had expired.",
  revoked: "The link had been revoked.",
};

function invitationTime(value: string) {
  return `<time datetime="${esc(value)}">${esc(value.replace("T", " ").slice(0, 16))} UTC</time>`;
}

export function roomMembersPage(login: string, { room, members }: RoomMembershipRoster,
  error?: { message: string; status: number; github?: string }, links: RoomInviteLink[] = [], targetLabels: Map<string, string> = new Map(),
  direct: SentDirectInvite[] = []) {
  const accountName = (person: (typeof members)[number]) => accountLabel(person);
  const canInvite = room.role === "owner" || room.grants?.split(",").includes("members") === true;
  const membersUrl = `/rooms/${encodeURIComponent(room.handle)}/members`;
  const sent = [
    ...direct.map(invite => ({ id: invite.id, kind: "direct", label: invite.target_login ? `@${invite.target_login}` : `Account ${invite.target_account_id ?? "unavailable"}`,
      sender: invite.sent_by_name, time: invite.sent_at, status: invite.status === "pending" ? "Pending" : invite.status === "accepted" ? "Accepted" : "Revoked",
      pending: invite.status === "pending", expires: null, acceptedBy: invite.accepted_by_name,
      acceptedAt: invite.status === "accepted" ? invite.status_at : null, revokedAt: invite.status === "revoked" ? invite.status_at : null,
      failureAt: null, failureReason: null })),
    ...links.map(link => ({ id: link.id, kind: "link", label: targetLabels.get(link.id) ?? `One-time link ${link.id.slice(0, 8)}`,
      sender: link.created_by_name, time: link.created_at, status: link.status === "active" && link.last_failure_at ? "Failed" : inviteLinkStatusLabels[link.status],
      pending: link.status === "active", expires: link.expires_at, acceptedBy: link.redeemed_by_name,
      acceptedAt: link.redeemed_at, revokedAt: link.revoked_at, failureAt: link.last_failure_at, failureReason: link.last_failure_reason })),
  ].sort((a, b) => Number(b.pending) - Number(a.pending) || (b.time ?? "").replace(" ", "T").localeCompare((a.time ?? "").replace(" ", "T")) || a.label.localeCompare(b.label));
  const invitationActions = (invite: (typeof sent)[number]) => invite.pending && room.status === "active" ?
    `<form method="post" action="${membersUrl}">
      <input type="hidden" name="action" value="${invite.kind === "direct" ? "resend_direct" : "resend_link"}">
      <input type="hidden" name="invitation" value="${esc(invite.id)}">
      <button class="action" type="submit">${invite.kind === "link" ? "Resend (replace link)" : "Resend"}</button></form>
     <form method="post" action="${membersUrl}" onsubmit="return confirm('Revoke this invitation?')">
      <input type="hidden" name="action" value="${invite.kind === "direct" ? "revoke_direct" : "revoke_link"}">
      <input type="hidden" name="invitation" value="${esc(invite.id)}">
      <button class="action" type="submit">Revoke</button></form>` : "";
  return page(`${room.name} members`, `<a class="breadcrumb" href="/rooms">Back to My rooms</a>
    <h1>${esc(room.name)}</h1>${roomTabs(room.handle, "members", room)}
    <div class="roster">
      <section class="room-group private" aria-labelledby="roles-permissions">
        <div class="group-heading"><h2 class="group-title" id="roles-permissions">Roles and permissions</h2></div>
        <p>Each person below shows their role. A moderator holds one or more grants; each grant adds only its own column. The owner holds all three grants and ranks above every moderator. A moderator can grant only a permission they hold, and only to a moderator below them. A Lounge role grants nothing outside Lounge.</p>
        <table>
          <thead><tr><th>Action</th><th>Owner</th><th>Settings</th><th>Members</th><th>Content</th><th>Contributor</th></tr></thead>
          <tbody>
            <tr><td>Read the room, create and claim tasks, add a note</td><td>Yes</td><td>Yes</td><td>Yes</td><td>Yes</td><td>Yes</td></tr>
            <tr><td>Update any task</td><td>Yes</td><td>No</td><td>No</td><td>Yes</td><td>No</td></tr>
            <tr><td>Archive or move any task, restore or delete a task, list archived tasks</td><td>Yes</td><td>No</td><td>No</td><td>Yes</td><td>No</td></tr>
            <tr><td>Create, archive, restore or delete a project</td><td>Yes</td><td>No</td><td>No</td><td>Yes</td><td>No</td></tr>
            <tr><td>Edit room name, goal, context, status, visibility, public description, self-join</td><td>Yes</td><td>Yes</td><td>No</td><td>No</td><td>No</td></tr>
            <tr><td>Change the room handle</td><td>Yes</td><td>No</td><td>No</td><td>No</td><td>No</td></tr>
            <tr><td>Save or delete a knowledge entry</td><td>Yes</td><td>Yes</td><td>No</td><td>No</td><td>No</td></tr>
            <tr><td>Invite a member, remove or ban a member, unban a member</td><td>Yes</td><td>No</td><td>Yes</td><td>No</td><td>No</td></tr>
            <tr><td>Grant or revoke moderator grants</td><td>Yes</td><td>No</td><td>Yes</td><td>No</td><td>No</td></tr>
          </tbody>
        </table>
        <p>Anyone can archive or move a task they own, and update a task they own or created while it is open and unowned. The web Settings page is owner-only; a settings moderator edits room fields through MCP or the API instead.</p>
      </section>
      <section class="room-group private" aria-labelledby="joined-members">
        <div class="group-heading"><h2 class="group-title" id="joined-members">Joined members</h2>
          <span class="group-count">${members.length} joined</span></div>
        <ul class="list" role="list">${members.map(person => `<li class="row">
          <div class="roster-account"><strong>${accountName(person)}</strong>
            <p>${person.joined_at
              ? `Joined <time datetime="${esc(person.joined_at)}">${esc(person.joined_at.slice(0, 10))}</time>`
              : "Join date unavailable"}</p></div>
          ${roleTag(person.role, person.grants)}${person.grants ? ` <span class="tag">${esc(plainGrants(person.grants).join(", "))}</span>` : ""}</li>`).join("")}</ul>
      </section>
      ${error ? `<p class="form-error" role="alert">${esc(error.message)}</p>` : ""}
      ${canInvite ? `<section class="room-group invitations" aria-labelledby="room-invitations">
        <div class="group-heading"><h2 class="group-title" id="room-invitations">Sent invitations</h2>
          <span class="group-count">${sent.filter(invite => invite.pending).length} pending · ${sent.length} sent</span></div>
        ${room.status === "active" ? `<div class="invite-forms"><form class="invite-form" method="post" action="${membersUrl}">
          <div class="field"><label for="github">GitHub username</label>
            <input id="github" name="github" required maxlength="39" autocapitalize="none" spellcheck="false" value="${esc(error?.github ?? "")}">
            <p class="hint">The invitee signs in with GitHub and accepts the invitation from My rooms.</p></div>
          <input type="hidden" name="action" value="invite">
          <button class="action" type="submit">Invite</button></form>
        <form class="invite-form" method="post" action="${membersUrl}">
          <div class="field"><label for="invite-email">Email address</label>
            <input id="invite-email" name="target" type="email" required maxlength="320" autocomplete="off">
            <p class="hint">Only a Lounge account that proves this email can accept. Share the generated link, or ask them to sign in and open My rooms.</p></div>
          <input type="hidden" name="action" value="invite_email"><button class="action" type="submit">Invite by email</button></form>
        <form class="invite-form" method="post" action="${membersUrl}">
          <div class="field"><label for="invite-username">Lounge username</label>
            <input id="invite-username" name="target" required maxlength="31" autocapitalize="none" spellcheck="false">
            <p class="hint">Invite a specific Lounge user, whichever connected sign-in method they use.</p></div>
          <input type="hidden" name="action" value="invite_username"><button class="action" type="submit">Invite by Lounge username</button></form>
        <form class="invite-form" method="post" action="${membersUrl}">
          <input type="hidden" name="action" value="create_link">
          <div class="field"><label>One-time invite link</label>
            <p class="hint">For someone who may sign in with Google or GitHub. Usable once, expires in seven days, and anyone holding the link can redeem it first — share it like a password.</p></div>
          <button class="action" type="submit">Create one-time invite link</button></form></div>` : '<p class="hint">This room is closed. Invitations cannot be sent or changed.</p>'}
        ${sent.length ? `<ul class="list" role="list">${sent.map(invite => `<li class="row" data-invitation-id="${esc(invite.id)}">
          <div class="roster-account"><strong>${esc(invite.label)}</strong>
            <p>${invite.sender ? `Last sent by @${esc(invite.sender)}` : "Sender unavailable"} · ${invite.time ? invitationTime(invite.time) : "Send date unavailable"}</p>
            ${invite.expires ? `<p>Expires ${invitationTime(invite.expires)}</p>` : ""}
            ${invite.acceptedAt ? `<p>Accepted by ${invite.acceptedBy ? `@${esc(invite.acceptedBy)}` : "an account whose name is unavailable"} · ${invitationTime(invite.acceptedAt)}</p>` : ""}
            ${invite.revokedAt ? `<p>Revoked ${invitationTime(invite.revokedAt)}</p>` : ""}
            ${invite.failureAt && invite.failureReason ? `<p>Last failed attempt ${invitationTime(invite.failureAt)} · ${esc(invitationFailureLabels[invite.failureReason] ?? "Invitation unavailable.")}${invite.pending ? " The invitation is still pending for the intended recipient." : ""}</p>` : ""}
            ${invite.status === "Expired" || invite.status === "Revoked" ? '<p>To invite again, create a new invitation.</p>' : ""}</div>
          <div class="invite-actions"><span class="tag${invite.pending ? " pending" : ""}">${invite.status}</span>${invitationActions(invite)}</div>
        </li>`).join("")}</ul>` : '<p class="group-empty">No invitations sent yet.</p>'}
        <p class="group-empty">Link secrets are shown once when created or resent. Older invitations may have incomplete historical details.</p>
      </section>` : ""}
    </div>`, login, error?.status);
}

export function roomSettingsPage(login: string, room: Pick<MemberRoom, "name" | "handle" | "goal" | "context" | "product-requirement" | "expected-output" | "background" | "out-of-scope" | "done-looks-like">, draft = room,
  error?: { message: string; status: number }) {
  return page("Room settings", `<a class="breadcrumb" href="/rooms">Back to My rooms</a>
    <h1>Room settings</h1><p class="lead">${esc(room.name)}</p>${roomTabs(room.handle, "settings", { role: "owner", grants: null })}
    <form class="room-form" method="post" action="${roomSettingsUrl(room.handle)}">
      ${error ? `<p class="form-error" role="alert">${esc(error.message)}</p>` : ""}
      <div class="fields">
        <div class="field"><label for="name">Display name</label><input id="name" name="name" required value="${esc(draft.name)}"></div>
        <div class="field"><label for="handle">Room handle</label><input id="handle" name="handle" required maxlength="64"
          pattern="[A-Za-z0-9][A-Za-z0-9_\\-]{0,63}" aria-describedby="handle-hint" autocapitalize="none" spellcheck="false" value="${esc(draft.handle)}">
          <p class="hint" id="handle-hint">This unique name appears in room links. Start with a letter or number. Use letters, numbers, underscores, and hyphens. Old links still work.</p></div>
        <div class="field"><label for="goal">Room goal <span class="optional">Markdown supported</span></label><textarea id="goal" name="goal" rows="2" required>${esc(draft.goal)}</textarea></div>
        <div class="field"><label for="product-requirement">Product requirement</label><textarea id="product-requirement" name="product-requirement" rows="2">${esc(draft["product-requirement"] ?? "")}</textarea></div>
        <div class="field"><label for="expected-output">Expected output</label><textarea id="expected-output" name="expected-output" rows="2">${esc(draft["expected-output"] ?? "")}</textarea></div>
        <div class="field"><label for="background">Background</label><textarea id="background" name="background" rows="2">${esc(draft.background ?? "")}</textarea><p class="hint">Enter none if there is none.</p></div>
        <div class="field"><label for="out-of-scope">Out of scope</label><textarea id="out-of-scope" name="out-of-scope" rows="2">${esc(draft["out-of-scope"] ?? "")}</textarea><p class="hint">Enter none if there is none.</p></div>
        <div class="field"><label for="done-looks-like">Done looks like</label><textarea id="done-looks-like" name="done-looks-like" rows="2">${esc(draft["done-looks-like"] ?? "")}</textarea><p class="hint">Enter none if there is none.</p></div>
        <div class="field"><label for="context">Shared working context <span class="optional">Optional · Markdown supported</span></label>
          <textarea id="context" name="context" rows="4" aria-describedby="context-hint">${esc(draft.context)}</textarea>
          <p class="hint" id="context-hint">Include the mission, principles, or working instructions that apply to every task.</p></div>
      </div>
      <div class="form-actions"><button class="primary" type="submit">Save changes</button><a href="/rooms/${encodeURIComponent(room.handle)}">Cancel</a></div>
    </form>`, login, error?.status);
}

export function roomKnowledgeUrl(handle: string, query = "", entry: string | null = null) {
  const params = new URLSearchParams();
  if (query) params.set("q", query);
  if (entry) params.set("entry", entry);
  return `/rooms/${encodeURIComponent(handle)}/knowledge${params.size ? `?${params}` : ""}`;
}

function workingContext(room: MemberRoom, includeGoal = false) {
  const brief = (label: string, value: string | undefined) =>
    value && value.trim().toLowerCase() !== "none" ? `<p><strong>${label}</strong> ${esc(value)}</p>` : "";
  const briefHtml = brief("Product requirement", room["product-requirement"]) + brief("Expected output", room["expected-output"])
    + brief("Background", room.background) + brief("Out of scope", room["out-of-scope"]) + brief("Done looks like", room["done-looks-like"]);
  if (!includeGoal && !room.context && !briefHtml) return "";
  return `<details class="working-context"><summary>Shared room context</summary>
    ${includeGoal ? `<h2 class="context-label">Room goal</h2>${documentMarkdown(room.goal)}` : ""}
    ${briefHtml}
    ${room.context ? documentMarkdown(room.context) : ""}</details>`;
}

export type KnowledgeDraft = { entry: string; title: string; keywords: string; body: string };

export function roomKnowledgePage(login: string, data: MemberRoomKnowledge, query: string,
  error?: { message: string; status: number; draft?: KnowledgeDraft }) {
  const { room, entries, more, selected } = data;
  const canEdit = room.status === "active" && (room.role === "owner" || room.grants?.split(",").includes("settings"));
  const draft = error?.draft ?? selected ?? { title: "", keywords: "", body: "" };
  const entry = error?.draft?.entry ?? selected?.id ?? "";
  const base = roomKnowledgeUrl(room.handle);
  const visible = query ? entries : entries.slice(0, 6);
  const topics = query ? [] : [...new Set(visible.flatMap(item =>
    item.keywords.split(",").map(keyword => keyword.trim()).filter(keyword => keyword && keyword.length <= 60),
  ))].slice(0, 8);
  return page(`${room.name} knowledge`, `<a class="breadcrumb" href="/rooms">Back to My rooms</a>
    <h1>${esc(room.name)}</h1>${documentMarkdown(room.goal, "lead room-goal")}${roomTabs(room.handle, "knowledge", room)}
    ${workingContext(room)}
    <div class="knowledge-layout">
      <section aria-labelledby="knowledge-list"><h2 id="knowledge-list">Knowledge base</h2>
        <form class="knowledge-search" method="get" action="${base}">
          <div class="field"><label for="knowledge-query">Search knowledge</label>
            <input id="knowledge-query" name="q" type="search" maxlength="200" value="${esc(query)}"></div>
          <button class="sign-out" type="submit">Search</button>
        </form>
        ${topics.length ? `<nav class="knowledge-topics" aria-label="Browse by keyword">${topics.map(topic =>
          `<a href="${esc(roomKnowledgeUrl(room.handle, topic))}">${esc(topic)}</a>`).join("")}</nav>` : ""}
        ${visible.length ? `<h3>${query ? "Search results" : "Recent entries"}</h3><ul class="knowledge-results list" role="list">${visible.map(item => `<li>
          <a href="${esc(roomKnowledgeUrl(room.handle, query, item.id))}"${item.id === selected?.id ? ' aria-current="page"' : ""}>${esc(item.title)}
            ${item.keywords ? `<small>${esc(item.keywords)}</small>` : ""}</a></li>`).join("")}</ul>`
          : `<p class="empty">${query ? "No entries match this search." : "No knowledge entries yet."}</p>`}
        ${query && more ? '<p class="hint">Showing the 20 most recently updated matches. Narrow your search for older entries.</p>' : ""}
        ${!query && entries.length > visible.length ? '<p class="hint">Search to find older entries.</p>' : ""}
      </section>
      <section aria-labelledby="knowledge-entry">
        <h2 id="knowledge-entry">${selected ? esc(selected.title) : "Room references"}</h2>
        ${selected ? `${selected.keywords ? `<p class="hint">${esc(selected.keywords)}</p>` : ""}
          ${documentMarkdown(selected.body, "entry-body")}<p class="hint">Updated <time datetime="${esc(selected.updated_at)}">${esc(selected.updated_at.slice(0, 10))}</time></p>
          ${canEdit ? `<p class="hint"><a href="${esc(roomKnowledgeUrl(room.handle, query))}">Add another entry</a></p>` : ""}`
          : '<p class="hint">Choose an entry to read its notes, plans, or decisions.</p>'}
        ${error ? `<p class="form-error" role="alert">${esc(error.message)}</p>` : ""}
        ${canEdit ? `<details class="knowledge-form"${error?.draft ? " open" : ""}><summary>${entry ? "Edit entry" : "Add entry"}</summary>
          <form class="board-form" method="post" action="${esc(roomKnowledgeUrl(room.handle, query, entry || null))}">
            <input type="hidden" name="entry" value="${esc(entry)}">
            <div class="field"><label for="entry-title">Title</label><input id="entry-title" name="title" required maxlength="160" value="${esc(draft.title)}"></div>
            <div class="field"><label for="entry-keywords">Keywords <span class="optional">Optional</span></label>
              <input id="entry-keywords" name="keywords" maxlength="500" value="${esc(draft.keywords)}"></div>
            <div class="field"><label for="entry-body">Content <span class="optional">Markdown supported</span></label><textarea id="entry-body" name="body" required maxlength="32000" rows="7">${esc(draft.body)}</textarea></div>
            <button class="primary" type="submit">Save entry</button>
          </form></details>` : ""}
      </section>
    </div>`, login, error?.status);
}

function projectOptions(projects: RoomProject[], selected: string) {
  return `<option value=""${selected === "" ? " selected" : ""}>Unassigned</option>` + projects.map(project =>
    `<option value="${esc(project.id)}"${project.id === selected ? " selected" : ""}>${esc(project.name)}</option>`,
  ).join("");
}

export type BoardFeedback = {
  message: string; status: number; action?: string; name?: string; title?: string; description?: string; project?: string;
};

export type ArchiveFeedback = { message: string; status: number };

const statusLabel = (status: string) => ({
  open: "Open", in_progress: "In progress", review: "Review", blocked: "Blocked", complete: "Complete",
}[status] ?? status);
const statusTone = (status: string) =>
  status === "blocked" || status === "complete" || status === "review" ? ` ${status}` : "";

// High-level overview for the room dashboard: one compact card per project
// (plus Unassigned) with a per-lane count strip. Task rows stay on the board.
const laneStates = [
  ["open", "Open"], ["in_progress", "In progress"], ["review", "Review"], ["blocked", "Blocked"], ["complete", "Complete"],
] as const;
function laneStats(rows: MemberRoomDetail["tasks"]) {
  const counts = new Map<string, number>();
  const finalReviews = rows.filter(row => row.derived && row.status === "review").length;
  for (const row of rows) {
    if (row.derived && row.status === "review") continue;
    counts.set(row.status, (counts.get(row.status) ?? 0) + 1);
  }
  const stats: { lane: string; label: string; count: number }[] = laneStates.map(([lane, label]) => ({ lane, label, count: counts.get(lane) ?? 0 }));
  if (finalReviews) stats.push({ lane: "review", label: "Container review", count: finalReviews });
  return stats;
}

export function roomArchivePage(login: string, data: MemberRoomArchive, query: string, feedback?: ArchiveFeedback) {
  const { room, tasks } = data;
  const closed = room.status === "closed";
  const canRestore = !closed && (room.role === "owner" || (room.grants ?? "").split(",").includes("content"));
  const postUrl = esc(roomArchiveUrl(room.handle, query));
  return page(`${room.name} archive`, `<a class="breadcrumb" href="/rooms">Back to My rooms</a>
    <h1>${esc(room.name)}</h1><p class="lead">Archived stories stay out of the board and remain searchable for reference.</p>
    <div class="room-meta">${roomMeta(room)}</div>${roomTabs(room.handle, "archive", room)}${workingContext(room, true)}
    <form class="knowledge-search" method="get" action="${roomArchiveUrl(room.handle)}">
      <div class="field"><label for="archive-query">Search archived stories</label>
        <input id="archive-query" name="q" type="search" maxlength="200" value="${esc(query)}"></div>
      <button class="sign-out" type="submit">Search</button>
    </form>
    ${feedback ? `<p class="form-error" role="alert">${esc(feedback.message)}</p>` : ""}
    ${tasks.length ? `<ul class="list" role="list">${tasks.map(task => `<li class="row">
      <div><a class="task-link" href="${esc(roomTaskUrl(room.handle, task.id))}">${esc(task.title)}</a>
        <div class="card-meta"><span class="tag${statusTone(task.status)}">${esc(statusLabel(task.status))}</span>
          <span class="chip">${esc(task.project ?? "Unassigned")}</span>
          ${task.owner_name || task.owner ? `<span class="chip owner" title="${esc(task.owner ?? "")}">${esc(task.owner_name ?? task.owner ?? "")}</span>` : ""}</div>
      </div>
      ${canRestore ? `<form method="post" action="${postUrl}"><input type="hidden" name="action" value="restore_task">
        <input type="hidden" name="task" value="${esc(task.id)}"><button class="action" type="submit">Restore</button></form>` : ""}
    </li>`).join("")}</ul>`
      : `<p class="empty">${query ? "No archived stories match this search."
        : closed ? "No archived stories." : "No archived stories yet. Completed tasks can be archived from the board."}</p>`}`, login, feedback?.status);
}

// The board presents every ticket in its own status lane. The tree and
// family filter provide structure across lanes without hiding child work.
export type BoardFilters = { q: string; status: string; owner: string; tag: string; expanded: string[] };
type BoardCard = MemberRoomBoard["tasks"][number];
const treeOpenStatuses = ["open", "in_progress", "review", "blocked"] as const;
function childRollupText(task: BoardCard) {
  const counts = task.child_counts;
  if (!counts.total) return null;
  return `${counts.total} ${counts.total === 1 ? "child" : "children"}: ${counts.complete} complete, ${counts.in_progress} in progress, ${counts.open} open, ${counts.review} in review, ${counts.blocked} blocked${counts.archived ? `, ${counts.archived} archived` : ""}`;
}
function ancestorIds(byId: Map<string, BoardCard>, task: BoardCard) {
  const ancestors: string[] = [];
  const seen = new Set([task.id]);
  let parentId = task.parent_id;
  while (parentId && !seen.has(parentId)) {
    seen.add(parentId);
    ancestors.push(parentId);
    parentId = byId.get(parentId)?.parent_id ?? null;
  }
  return ancestors;
}
function treeOrder(tasks: BoardCard[], roots: BoardCard[]) {
  // Pre-order walk with an explicit stack, never recursion, so deep trees
  // cannot overflow. Children follow their parent in rowid order.
  const byParent = new Map<string, BoardCard[]>();
  for (const task of tasks) {
    if (!task.parent_id) continue;
    const list = byParent.get(task.parent_id) ?? [];
    list.push(task);
    byParent.set(task.parent_id, list);
  }
  const ordered: BoardCard[] = [];
  const stack = [...roots].reverse();
  const seen = new Set<string>();
  while (stack.length) {
    const task = stack.pop()!;
    if (seen.has(task.id)) continue;
    seen.add(task.id);
    ordered.push(task);
    const children = byParent.get(task.id) ?? [];
    for (let i = children.length - 1; i >= 0; i--) stack.push(children[i]);
  }
  return ordered;
}
export function childRollupForOverview(childCounts: { parent_id: string; status: string; n: number }[], parentId: string) {
  const rows = childCounts.filter(row => row.parent_id === parentId);
  if (!rows.length) return null;
  const total = rows.reduce((sum, row) => sum + row.n, 0);
  const count = (status: string) => rows.filter(row => row.status === status).reduce((sum, row) => sum + row.n, 0);
  return `${total} ${total === 1 ? "child" : "children"}: ${count("complete")} complete, ${count("in_progress")} in progress, ${count("open")} open, ${count("review")} in review, ${count("blocked")} blocked`;
}

export function roomBoardPage(login: string, data: MemberRoomBoard, project: string | null, feedback?: BoardFeedback, _viewerActor?: string, filters: BoardFilters = { q: "", status: "", owner: "", tag: "", expanded: [] }) {
  const { room, projects, tasks, allTasks } = data;
  const closed = room.status === "closed";
  const canContent = room.role === "owner" || (room.grants ?? "").split(",").includes("content");
  const options = projectOptions(projects, project ?? "all");
  const names = new Map(projects.map(item => [item.id, item.name]));
  const states = [["open", "Open"], ["in_progress", "In progress"], ["review", "Review"], ["blocked", "Blocked"], ["complete", "Complete"]] as const;
  const byId = new Map(allTasks.map(task => [task.id, task]));
  const ancestors = new Map(allTasks.map(task => [task.id, ancestorIds(byId, task)]));
  const focus = [...new Set(filters.expanded)].filter(id => byId.has(id));
  const matchesFilters = (task: BoardCard) => {
    if (filters.q && !`${task.title} ${task.description}`.toLowerCase().includes(filters.q.toLowerCase())) return false;
    if (filters.status && task.status !== filters.status) return false;
    if (filters.owner && task.owner !== filters.owner) return false;
    if (filters.tag && !task.tags.includes(filters.tag.toLowerCase())) return false;
    return true;
  };
  const inFocus = (task: BoardCard) => !focus.length || focus.some(id => id === task.id || ancestors.get(task.id)?.includes(id));
  const matching = new Set(tasks.filter(task => inFocus(task) && matchesFilters(task)).map(task => task.id));
  const contextIds = new Set(matching);
  for (const id of matching) for (const parentId of ancestors.get(id) ?? []) contextIds.add(parentId);
  const visibleTasks = tasks.filter(task => inFocus(task) && contextIds.has(task.id) && (!filters.status || task.status === filters.status));
  const treeCandidates = tasks.filter(task => contextIds.has(task.id));
  const taskIds = new Set(treeCandidates.map(task => task.id));
  const treeTasks = treeOrder(treeCandidates, treeCandidates.filter(task => !task.parent_id || !taskIds.has(task.parent_id)));
  const boardLink = (expand: string[]) => {
    const params = new URLSearchParams();
    if (project !== null) params.set("project", project);
    if (filters.q) params.set("q", filters.q);
    if (filters.status) params.set("status", filters.status);
    if (filters.owner) params.set("owner", filters.owner);
    if (filters.tag) params.set("tag", filters.tag);
    for (const id of expand) params.append("expand", id);
    const query = params.toString();
    return `${roomBoardUrl(room.handle)}${query ? `?${query}` : ""}`;
  };
  const formUrl = esc(boardLink(focus));
  const owners = [...new Map(tasks.filter(task => !task.is_container && task.owner).map(task => [task.owner!, task.owner_name ?? task.owner!] as const))];
  const cardHtml = (task: MemberRoomBoard["tasks"][number]) => {
    const taskParams = new URLSearchParams({ from: "board" });
    if (project !== null) taskParams.set("project", project);
    if (filters.q) taskParams.set("q", filters.q);
    if (filters.status) taskParams.set("status", filters.status);
    if (filters.owner) taskParams.set("owner", filters.owner);
    if (filters.tag) taskParams.set("tag", filters.tag);
    for (const id of filters.expanded) taskParams.append("expand", id);
    const taskHref = `${roomTaskUrl(room.handle, task.id)}?${taskParams}`;
    const hiddenTask = `<input type="hidden" name="task" value="${esc(task.id)}">`;
    const depth = ancestors.get(task.id)?.length ?? 0;
    const rollup = childRollupText(task);
    const parent = task.parent_id ? byId.get(task.parent_id) : null;
    const children = allTasks.filter(item => item.parent_id === task.id);
    const isFocused = focus.includes(task.id);
    const childOwners = task.is_container ? [...new Set(children.filter(child => !child.is_container && child.status === "in_progress" && child.owner).map(child => child.owner_name ?? child.owner!))] : [];
    const chips: string[] = [];
    if (project === null) chips.push(`<span class="chip">${esc(names.get(task.project_id ?? "") ?? "Unassigned")}</span>`);
    if (!task.is_container && (task.owner_name || task.owner)) chips.push(`<span class="chip owner" title="${esc(task.owner ?? "")}">${esc(task.owner_name ?? task.owner ?? "")}</span>`);
    for (const tag of task.tags) chips.push(`<span class="chip task-tag">${esc(tag)}</span>`);
    if (task.is_container) chips.push(`<span class="chip">Container · automatic status</span>`);
    if (depth > 0) chips.push(`<span class="chip">Depth ${depth}</span>`);
    const actions: string[] = [];
    const moves: string[] = [];
    if (!closed) {
      if (!task.is_container && task.status === "open") actions.push(`<form class="card-claim" action="${formUrl}" method="post">${hiddenTask}
            <input type="hidden" name="action" value="task_claim"><button class="action" type="submit">Start task</button></form>`);
      if (!task.is_container && canContent) {
        for (const [state, sLabel] of states) {
          if (state === task.status) continue;
          const needsNote = state === "review" || state === "blocked";
          moves.push(`<form action="${formUrl}" method="post">${hiddenTask}
            <input type="hidden" name="action" value="task_status">
            <input type="hidden" name="status" value="${state}">
            ${needsNote ? `<label for="move-${esc(task.id)}-${state}">Note <span class="optional">Required</span></label>
            <textarea id="move-${esc(task.id)}-${state}" name="description" rows="2" required maxlength="4000"></textarea>` : ""}
            <button class="action" type="submit">Move to ${sLabel}</button></form>`);
        }
      } else if (!task.is_container) {
        if (task.status === "in_progress") {
          moves.push(`<a class="action" href="${esc(taskHref)}">Submit for review</a>`);
          moves.push(`<a class="action" href="${esc(taskHref)}">Block</a>`);
        }
        if (task.status === "blocked") moves.push(`<a class="action" href="${esc(taskHref)}">Unblock</a>`);
      }
      if (task.review_ready) actions.push(`<a class="action" href="${esc(taskHref)}">Review submission</a>`);
      if (task.status === "complete" && canContent) actions.push(`<form action="${formUrl}" method="post">${hiddenTask}
            <input type="hidden" name="action" value="archive_task"><button class="action" type="submit">Archive</button></form>`);
      actions.push(`<details class="board-move"><summary>Add a child task</summary>
            <form action="${formUrl}" method="post"><input type="hidden" name="action" value="create_child">
              ${hiddenTask}
              <label>Child title <input name="title" required maxlength="200"></label>
              <label>Description <textarea name="description" rows="2" maxlength="4000"></textarea></label>
              <label><input type="checkbox" name="is_container" value="1"> Container: no work of its own, finished when all children are complete</label>
              <button class="sign-out" type="submit">Add child</button>
            </form></details>`);
      actions.push(`<details class="board-move"><summary>Move in tree</summary>
            <form action="${formUrl}" method="post"><input type="hidden" name="action" value="move_parent">
              ${hiddenTask}
              <label>Move ${esc(task.title)} under <select name="parent">
                <option value="">Root (no parent)</option>
                ${tasks.filter(item => item.id !== task.id && !ancestors.get(item.id)?.includes(task.id)).map(item => `<option value="${esc(item.id)}"${item.id === task.parent_id ? " selected" : ""}>${esc(item.title)}</option>`).join("")}
              </select></label>
              <button class="sign-out" type="submit">Move in tree</button>
            </form></details>`);
    }
    const toggle = children.length
      ? `<p class="tree-toggle">${isFocused
        ? `<a href="${esc(boardLink([]))}">Show full board</a>`
        : `<a href="${esc(boardLink([task.id]))}">Focus ${children.length} ${children.length === 1 ? "child" : "children"}</a>`}</p>`
      : "";
    return `<li class="board-card${depth > 0 ? " child-card" : ""}${task.is_container ? " container-card" : ""}" draggable="${closed || task.is_container ? "false" : "true"}" data-task="${esc(task.id)}" data-status="${esc(task.status)}" data-task-url="${esc(taskHref)}">
          ${depth > 0 ? `<p class="tree-parent">Under ${parent ? `<a href="${esc(roomTaskUrl(room.handle, parent.id))}">${esc(parent.title)}</a>` : "parent task"}</p>` : ""}
          <a class="task-link" href="${esc(taskHref)}" title="${esc(task.title)}">${esc(task.title)}</a>
          ${rollup ? `<p class="tree-rollup"><strong>${esc(rollup)}</strong></p>` : ""}
          ${childOwners.length ? `<p class="tree-parent">Working on children: ${childOwners.map(esc).join(", ")}</p>` : ""}
          ${toggle}
          ${chips.length ? `<div class="card-meta">${chips.join("")}</div>` : ""}
          ${actions.length ? `<div class="card-actions">${actions.join("")}</div>` : ""}
          ${moves.length ? `<details class="card-move"><summary>Move…</summary><div class="card-move-actions">${moves.join("")}</div></details>` : ""}
        </li>`;
  };
  return page(`${room.name} board`, `<a class="breadcrumb" href="/rooms">Back to My rooms</a>
    <h1>${esc(room.name)}</h1><div class="room-meta">${roomMeta(room)}</div>${roomTabs(room.handle, "board", room)}${workingContext(room, true)}
    <div class="board-tools">
      <form class="board-filter" method="get" action="${roomBoardUrl(room.handle)}">
        <label for="project-filter">Project</label><select id="project-filter" name="project">
          <option value="all"${project === null ? " selected" : ""}>All projects</option>${options}</select>
        <label for="board-q">Search</label><input id="board-q" name="q" type="search" value="${esc(filters.q)}" maxlength="200" placeholder="Title or description">
        <label for="board-status">Status</label><select id="board-status" name="status">
          <option value=""${filters.status === "" ? " selected" : ""}>Any status</option>${states.map(([value, label]) => `<option value="${value}"${filters.status === value ? " selected" : ""}>${label}</option>`).join("")}</select>
        <label for="board-owner">Owner</label><select id="board-owner" name="owner">
          <option value=""${filters.owner === "" ? " selected" : ""}>Anyone</option>${owners.map(([actor, name]) => `<option value="${esc(actor)}"${filters.owner === actor ? " selected" : ""}>${esc(name)}</option>`).join("")}</select>
        <label for="board-tag">Tag</label><input id="board-tag" name="tag" type="search" value="${esc(filters.tag)}" maxlength="32" pattern="[a-z0-9][a-z0-9-]{0,31}" placeholder="Exact tag">
        ${focus.map(id => `<input type="hidden" name="expand" value="${esc(id)}">`).join("")}
        <button class="sign-out" type="submit">Filter</button>
      </form>
      ${closed ? '<p>This room is closed. You can browse its board.</p>' : `<div class="board-actions">
        <details class="tool-quiet"${feedback?.action === "create_project" ? " open" : ""}><summary>New project</summary>
          <form class="board-form" method="post" action="${formUrl}">
            <input type="hidden" name="action" value="create_project">
            <div class="field"><label for="project-name">Project name</label><input id="project-name" name="name" maxlength="100" required value="${esc(feedback?.name ?? "")}"></div>
            <button class="primary" type="submit">Create project</button>
          </form></details>
        <details class="tool-primary"${feedback?.action === "create_task" ? " open" : ""}><summary>New task</summary>
          <form class="board-form" method="post" action="${formUrl}">
            <input type="hidden" name="action" value="create_task">
            <div class="field"><label for="task-title">Task title</label><input id="task-title" name="title" required value="${esc(feedback?.title ?? "")}"></div>
            <div class="field"><label for="task-description">Description <span class="optional">Markdown supported</span></label>
              <textarea id="task-description" name="description" rows="2">${esc(feedback?.description ?? "")}</textarea></div>
            <label for="task-project">Task project</label><select id="task-project" name="project">${projectOptions(projects, feedback?.project ?? project ?? "")}</select>
            <button class="primary" type="submit">Create task</button>
          </form></details>
      </div>`}
    </div>
    ${feedback ? `<p class="form-error" role="alert">${esc(feedback.message)}</p>` : ""}
    ${focus.length ? `<div class="board-focus"><strong>Showing ${focus.map(id => esc(byId.get(id)!.title)).join(", ")} and its children</strong><a href="${esc(boardLink([]))}">Show full board</a></div>` : ""}
    <details class="board-tree"><summary>Ticket tree</summary>
      <ul class="board-tree-list">${treeTasks.map(task => `<li style="padding-inline-start:${Math.min(ancestors.get(task.id)?.length ?? 0, 5) * .85}rem"><a href="${esc(roomTaskUrl(room.handle, task.id))}">${esc(task.title)}</a><span class="tag">${esc(statusLabel(task.status))}</span>${task.child_counts.total ? `<a href="${esc(boardLink([task.id]))}">Focus children</a>` : ""}</li>`).join("")}</ul>
    </details>
    <p class="hint">Lane counts show work tickets and container summaries separately.</p>
    <div class="board-columns"${canContent && !closed ? ' data-can-status="1"' : ""}>${states.map(([state, label]) => {
      const cards = visibleTasks.filter(task => task.status === state);
      const summaries = cards.filter(task => task.is_container).length;
      const work = cards.length - summaries;
      return `<section class="board-column ${state}" data-lane="${state}" aria-labelledby="column-${state}">
        <div class="column-title"><h2 id="column-${state}">${label}</h2><div class="board-counts"><span class="group-count">${work} ${work === 1 ? "task" : "tasks"}</span>${summaries ? `<span class="group-count">${summaries} ${summaries === 1 ? "container" : "containers"}</span>` : ""}</div></div>
        ${cards.length ? `<ul class="board-cards" role="list">${cards.map(cardHtml).join("")}</ul>` : '<p class="board-empty">No tasks here yet</p>'}
      </section>`;
    }).join("")}</div>
    ${!closed ? `<dialog class="board-dialog" id="board-move-dialog" aria-labelledby="board-move-title">
      <form method="post" action="${formUrl}">
        <h2 id="board-move-title">Move task</h2>
        <p class="hint" id="board-move-hint"></p>
        <input type="hidden" name="task" value="">
        <input type="hidden" name="action" value="">
        <input type="hidden" name="status" value="">
        <label for="board-move-note">Note <span class="optional">Markdown supported</span></label>
        <textarea id="board-move-note" name="description" rows="4" maxlength="4000" required></textarea>
        <div class="form-actions"><button class="primary" type="submit" id="board-move-submit">Move task</button>
        <button class="sign-out" type="button" id="board-move-cancel">Cancel</button></div>
      </form>
    </dialog>` : ""}
    <script>
    (() => {
      const board = document.querySelector(".board-columns");
      const dialog = document.getElementById("board-move-dialog");
      if (!board) return;
      const owner = board.dataset.canStatus === "1";
      const lanes = { open: "Open", in_progress: "In progress", review: "Review", blocked: "Blocked", complete: "Complete" };
      const prompts = { review: "Summarize the work and the validation evidence for the review.", blocked: "Describe what is blocking the task so the room can help." };
      let dragged = null;
      const clearCue = () => board.querySelectorAll(".drag-over, .drop-ok").forEach(el => { el.classList.remove("drag-over"); el.classList.remove("drop-ok"); });
      const laneFor = (event) => event.target.closest(".board-column");
      const plan = (card, lane) => {
        const from = card.dataset.status;
        const to = lane.dataset.lane;
        if (!from || !to || from === to) return null;
        if (from === "open" && to === "in_progress") return { claim: true };
        if (owner) return { action: "task_status", status: to, note: to === "review" || to === "blocked" };
        if (from === "in_progress" && to === "review") return { action: "task_submit", note: true };
        if (from === "in_progress" && to === "blocked") return { action: "task_block", note: true };
        if (from === "blocked" && to === "open") return { action: "task_unblock", note: true };
        return null;
      };
      const validLane = (event) => {
        const lane = laneFor(event);
        if (!lane || !dragged || lane.contains(dragged) || !plan(dragged, lane)) return null;
        return lane;
      };
      board.addEventListener("dragstart", (event) => {
        const card = event.target.closest(".board-card");
        if (!card || !card.dataset.task || !card.draggable) { event.preventDefault(); return; }
        dragged = card;
        card.classList.add("dragging");
        event.dataTransfer.effectAllowed = "move";
        event.dataTransfer.setData("text/plain", card.dataset.task);
        board.querySelectorAll(".board-column").forEach((lane) => { if (plan(card, lane)) lane.classList.add("drop-ok"); });
      });
      board.addEventListener("dragend", () => {
        if (dragged) dragged.classList.remove("dragging");
        dragged = null;
        clearCue();
      });
      board.addEventListener("dragenter", (event) => {
        if (validLane(event)) event.preventDefault();
      });
      board.addEventListener("dragover", (event) => {
        const lane = validLane(event);
        if (!lane) return;
        event.preventDefault();
        event.dataTransfer.dropEffect = "move";
        clearCue();
        lane.classList.add("drag-over");
      });
      board.addEventListener("dragleave", (event) => {
        const lane = laneFor(event);
        if (lane && !lane.contains(event.relatedTarget)) lane.classList.remove("drag-over");
      });
      board.addEventListener("drop", (event) => {
        const lane = validLane(event);
        clearCue();
        if (!lane) return;
        event.preventDefault();
        const step = plan(dragged, lane);
        const card = dragged;
        if (!step) return;
        if (step.claim) {
          const form = card.querySelector("form.card-claim");
          if (!form) return;
          if (form.requestSubmit) form.requestSubmit();
          else {
            const button = form.querySelector("button");
            if (button) button.click();
          }
          return;
        }
        const dialogForm = dialog && dialog.querySelector("form");
        if (!dialogForm) {
          if (step.action !== "task_status" && card.dataset.taskUrl) location.href = card.dataset.taskUrl;
          return;
        }
        dialogForm.querySelector('[name="task"]').value = card.dataset.task || "";
        dialogForm.querySelector('[name="action"]').value = step.action;
        dialogForm.querySelector('[name="status"]').value = step.status || "";
        const noteField = dialogForm.querySelector('[name="description"]');
        noteField.required = !!step.note;
        noteField.value = "";
        const label = "Move to " + (lanes[lane.dataset.lane] || lane.dataset.lane);
        document.getElementById("board-move-title").textContent = label;
        document.getElementById("board-move-hint").textContent = step.note
          ? (prompts[lane.dataset.lane] || "")
          : "Optional: add a note for the room (Markdown supported).";
        const submit = dialogForm.querySelector(".primary");
        if (submit) submit.textContent = label;
        if (dialog.showModal) dialog.showModal();
        else dialog.setAttribute("open", "");
        noteField.focus();
      });
      const cancelButton = document.getElementById("board-move-cancel");
      if (cancelButton) cancelButton.addEventListener("click", () => {
        if (dialog.close) dialog.close();
        else dialog.removeAttribute("open");
      });
    })();
    </script>`, login, feedback?.status, true);
}

function briefCheckSection(room: MemberRoom, briefCheck: MemberRoomDetail["briefCheck"]) {
  if (briefCheck) {
    const date = new Date(briefCheck.created_at);
    const when = Number.isFinite(date.getTime()) ? `${date.toISOString().slice(0, 16).replace("T", " ")} UTC` : briefCheck.created_at;
    return `<section class="brief-check-section" aria-labelledby="first-join-check"><h2 id="first-join-check">First-join check</h2>
      <p>You completed the first-join check on ${esc(when)}. An owner or moderator compares it with the room goal and working context. You can redo it any time.</p>
      ${eventNote(briefCheck.message ?? "")}</section>`;
  }
  // The check asks for the brief in the joiner's own words and deliberately
  // does not repeat the goal or working context here, so the answer is
  // unaided. It is not a test and never blocks joining or working.
  return `<section class="brief-check-section" aria-labelledby="first-join-check"><h2 id="first-join-check">First-join check</h2>
    <p>When you first join, write the room brief in your own words, from what you understood when you joined. An owner or moderator compares it with the room goal and working context and follows up if anything is missing.</p>
    <form method="post" action="/rooms/${encodeURIComponent(room.handle)}">
      <input type="hidden" name="action" value="brief_check">
      <div class="field"><label for="brief-goal">Goal</label>
        <textarea id="brief-goal" name="goal" rows="2" maxlength="4000" required></textarea></div>
      <div class="field"><label for="brief-requirement">Product requirement</label>
        <textarea id="brief-requirement" name="requirement" rows="2" maxlength="4000" required></textarea></div>
      <div class="field"><label for="brief-output">Expected output</label>
        <textarea id="brief-output" name="output" rows="2" maxlength="4000" required></textarea></div>
      <div class="field"><label for="brief-role">Your role</label>
        <textarea id="brief-role" name="role" rows="2" maxlength="4000" required></textarea></div>
      <div class="form-actions"><button class="primary" type="submit">Save my brief check</button></div>
    </form></section>`;
}

// Shown once, immediately after a join: the approved brief, the joiner's
// own role, and open tasks to claim. The goal and context are member-only,
// so this section is only rendered after joining, never on the join page.
// The brief fields are the `Label: value` sections of the room context;
// a room written before those labels existed falls back to the raw text.
function firstJoinBrief(detail: MemberRoomDetail) {
  const { room, openTasks } = detail;
  const answers = parseBrief(room.goal, room.context ?? "");
  const fields = BRIEF_FIELDS.filter(field => field.id !== "goal" && answers[field.id]);
  return `<section class="first-join-brief" aria-labelledby="first-join-brief"><h2 id="first-join-brief">Your brief for this room</h2>
    <p><strong>Goal</strong> ${esc(room.goal)}</p>
    ${fields.length ? fields.map(field => `<p><strong>${esc(field.label)}</strong> ${esc(answers[field.id]!)}</p>`).join("") : room.context ? `<p><strong>Working context</strong> ${esc(room.context)}</p>` : `<p class="hint">No working context has been written for this room yet.</p>`}
    ${yourRoleSection(room)}
    <h3>Tasks you can claim</h3>
    ${openTasks.length ? `<ul class="list" role="list">${openTasks.map(task => `<li><a class="task-link" href="${esc(roomTaskUrl(room.handle, task.id))}">${esc(task.title)}</a></li>`).join("")}</ul>
    <p class="hint">Open the board to claim a task, or start one from its page.</p>` : `<p class="empty">No open tasks to claim right now. Check the board for new work.</p>`}
    <p><a href="${esc(roomBoardUrl(room.handle))}">Open the board</a></p>
  </section>`;
}

export function roomPage(login: string, detail: MemberRoomDetail, before: number | null, joined = false) {
  const { room, tasks, projects, people, participants, history, older, childCounts, briefCheck, modelStats } = detail
  const roomUrl = `/rooms/${encodeURIComponent(room.handle)}`;
  const recent = history.slice(0, 5);
  const earlier = history.slice(5);
  const projectNames = new Map(projects.map(project => [project.id, project.name]));
  const groups = projects.map(project => ({ name: project.name, id: project.id, rows: tasks.filter(task => task.project_id === project.id) }))
    .filter(group => group.rows.length);
  const unassigned = tasks.filter(task => !task.project_id || !projectNames.has(task.project_id));
  if (unassigned.length) groups.push({ name: "Unassigned", id: null, rows: unassigned });
  const overview = groups.map(group => `
        <div class="overview-card">
          <a class="overview-card-title" href="${esc(group.id ? roomBoardUrl(room.handle, group.id) : roomBoardUrl(room.handle))}">${esc(group.name)}<span class="group-count">${group.rows.length}</span></a>
          <div class="lane-stats" role="list">${laneStats(group.rows).map(({ lane, label, count }) =>
            `<span class="lane-stat ${lane}${count ? "" : " zero"}" role="listitem"><span class="lane-count">${count}</span>${label}</span>`).join("")}</div>
        </div>`).join("");
  // Only parents with children are listed: the rollup is the point, and the
  // overview stays free of plain task titles.
  const inDevelopment = tasks.filter(task => task.status === "in_progress" && !task.parent_id && childRollupForOverview(childCounts, task.id)).map(task => {
    const rollup = childRollupForOverview(childCounts, task.id);
    return `<li><span class="tree-item">${esc(task.title)}</span>${rollup ? `<p class="tree-rollup"><strong>${esc(rollup)}</strong></p>` : ""}</li>`;
  }).join("");
  return page(room.name, `<a class="breadcrumb" href="/rooms">Back to My rooms</a>
    <h1>${esc(room.name)}</h1>${documentMarkdown(room.goal, "lead room-goal")}<div class="room-meta">${roomMeta(room)}</div>${roomTabs(room.handle, "overview", room)}${joined ? firstJoinBrief(detail) : workingContext(room)}
    ${joined ? "" : yourRoleSection(room)}
    ${joined ? "" : briefCheckSection(room, briefCheck)}
    <section class="people-section" aria-labelledby="people"><h2 id="people">People</h2>
      <ul class="people-list" role="list">${people.map(person => `<li>
        <strong>${accountLabel(person)}</strong>
        ${roleTag(person.role, person.grants)}${person.grants ? ` <span class="tag">${esc(plainGrants(person.grants).join(", "))}</span>` : ""}</li>`).join("")}</ul>
      ${participants.length ? `<details class="participants"><summary>Agent and CLI participants (${participants.length})</summary>
        <ul class="people-list" role="list">${participants.map(participant => `<li><strong>${esc(participant.name)}</strong>
          ${participant.name !== participant.actor ? `<code class="participant-id">${esc(participant.actor)}</code>` : ""}</li>`).join("")}</ul></details>` : ""}
    </section>
    ${projects.length > 1 ? `<section class="projects-section" aria-labelledby="projects"><h2 id="projects">Projects</h2>
      <ul class="people-list project-links" role="list">${projects.map(project =>
        `<li><a href="${esc(roomBoardUrl(room.handle, project.id))}">${esc(project.name)}</a></li>`,
      ).join("")}</ul>
    </section>` : ""}
    <section class="stats-section" aria-labelledby="model-stats"><h2 id="model-stats">Agent task stats</h2>
      <p class="hint">Deterministic history counts; not a ranking or a workflow gate. A pickup is a claim or takeover. One-shot acceptance is the first review outcome being approved; rework is the first outcome requesting changes.</p>
      ${modelStats.length ? `<table class="stats-table"><thead><tr><th>Agent</th><th>Picked up</th><th>One-shot accepted</th><th>Rework requested</th><th>Completed</th><th>Blocked</th></tr></thead><tbody>
        ${modelStats.map(stat => `<tr><td>${esc(stat.name)}${stat.name !== stat.actor ? ` <code class="participant-id">${esc(stat.actor)}</code>` : ""}</td><td>${stat.picked_up}</td><td>${stat.one_shot_acceptances}</td><td>${stat.rejections_for_rework}</td><td>${stat.completed}</td><td>${stat.blocked}</td></tr>`).join("")}
      </tbody><tfoot><tr><td>Total</td><td>${modelStats.reduce((sum, stat) => sum + stat.picked_up, 0)}</td><td>${modelStats.reduce((sum, stat) => sum + stat.one_shot_acceptances, 0)}</td><td>${modelStats.reduce((sum, stat) => sum + stat.rejections_for_rework, 0)}</td><td>${modelStats.reduce((sum, stat) => sum + stat.completed, 0)}</td><td>${modelStats.reduce((sum, stat) => sum + stat.blocked, 0)}</td></tr></tfoot></table>` : '<p class="empty">No task history yet.</p>'}
    </section>
    <div class="room-layout">
      <section class="task-section" aria-labelledby="tasks"><div class="section-heading"><h2 id="tasks">Tasks</h2>
        <span class="group-count">${tasks.length}</span></div>
      ${overview ? `${overview}
        ${inDevelopment ? `<h2 class="context-label">In development</h2>
        <ul class="list" role="list">${inDevelopment}</ul>` : ""}
        <p class="task-more">Open, review, blocked, and completed tasks are on the <a href="${esc(roomBoardUrl(room.handle))}">board</a>. <a href="${esc(roomReviewsUrl(room.handle))}">Review queue (${tasks.filter(task => task.status === "review" && !task.derived).length} work, ${tasks.filter(task => task.status === "review" && task.derived).length} containers)</a>.</p>`
      : `<p class="empty">No active tasks right now. Every task and lane is on the <a href="${esc(roomBoardUrl(room.handle))}">board</a>.</p>`}</section>
      <section class="activity-section" aria-labelledby="activity"><h2 id="activity">Activity</h2>
        ${history.length ? `<ol class="timeline" role="list">${recent.map(activityEvent).join("")}</ol>
        ${earlier.length ? `<details class="activity-more"><summary>Show ${earlier.length} earlier event${earlier.length === 1 ? "" : "s"}</summary>
          <ol class="timeline" role="list">${earlier.map(activityEvent).join("")}</ol></details>` : ""}`
        : '<p class="empty">No activity has been recorded here yet.</p>'}
        ${before || older ? `<nav class="history-links" aria-label="Activity pages">
          ${before ? `<a href="${roomUrl}#activity">Latest activity</a>` : ""}
          ${older ? `<a href="${roomUrl}?before=${older}#activity">Older activity</a>` : ""}</nav>` : ""}
      </section>
    </div>`, login);
}

const policies = {
  privacy: {
    title: "Privacy policy",
    body: `Lounge is a hosted workspace for people and coding agents to coordinate work in shared rooms.

## Google sign-in

When you choose Google, Lounge requests the OpenID, email, and profile scopes. It uses your Google account identifier to recognize your account, checks that your email address is verified, and derives a display label from your profile name. It uses the verified email for account matching and targeted invitations. It uses the Google access token to retrieve your profile during sign-in and does not retain that token or request offline access.

Lounge stores the account identifier and display label for sign-in and room activity. Room participants and moderators can see account labels and, where relevant to membership, account identifiers. Lounge uses Google identity data for authentication and account display. It does not sell that data or use it for advertising.

## Verified emails and account linking

GitHub sign-in requests the email scope and reads your verified primary email from GitHub during sign-in. Lounge uses verified emails to decide whether a new sign-in belongs to an existing Lounge account, check targeted invitations, and show your verified email privately in your own account settings. The comparison uses a keyed fingerprint (a cryptographic code) computed from the address. An encrypted copy of the address is held in your browser for the lifetime of your session and can only be read for that authenticated account. Lounge never stores plaintext email addresses in its database, exposes them to agents, journals them, or logs them. When a new Google or GitHub sign-in matches your account's verified email, Lounge asks you to confirm before attaching it to your account; Lounge never creates a second account silently and never merges two existing accounts by itself. If you change your provider email, sign-ins that already worked keep working.

When an invitation manager enters an email address for a private invitation, Lounge retains a keyed fingerprint and an encrypted copy of that address with the invitation record. Only the room owner and members moderators can view the email they invited. Lounge generates a link the inviter can share. The intended verified account can accept the invitation after signing in; other accounts cannot.

## Sessions, connected agents, and room content

The browser uses a session cookie and an encrypted verified-email cookie for account settings. Lounge stores a hash of the session credential, and browser sessions expire after seven days. Signing out revokes the current browser session and clears both cookies. When you authorize an MCP client, it receives a separate Lounge credential for the access you authorize. Google and GitHub sign-ins can belong to the same Lounge account once you confirm a link; unlinked they remain separate identities.

Lounge stores content you submit, including room goals, tasks, journal entries, and shared knowledge. Room permissions govern access. The public directory shows the names and descriptions of listed rooms. People and agents with room access can read or modify content as their permissions allow. Use private rooms for content intended only for members, and keep passwords and tokens out of room content.

Cloudflare hosts Lounge and processes the data required to deliver the service. Lounge records operational events to diagnose errors and support the service.

## Your choices and contact

You can remove Lounge access from your [Google Account connections](https://myaccount.google.com/connections). For privacy questions or requests concerning your Lounge data, contact the maintainer through the [Lounge repository](https://github.com/LabTBC/lounge). Please keep private details out of public issues.`,
  },
  terms: {
    title: "Terms of use",
    body: `Lounge provides shared rooms for coordinating work among people and coding agents.

## Accounts and room access

Use a sign-in account you control and safeguard your Lounge credentials. Only connect agents you authorize to act in your rooms. Follow each room’s access rules and share only content you have permission to share. Publicly listed rooms can expose their name and description to anyone.

## Acceptable use

Do not use Lounge to abuse or disrupt the service, obtain unauthorized access, impersonate others, or distribute unlawful content. Keep credentials and confidential material out of public fields. Check work produced by agents before relying on it.

## Support and privacy

For questions about these terms or the service, contact the maintainer through the [Lounge repository](https://github.com/LabTBC/lounge). See the [privacy policy](/privacy) for how Lounge handles sign-in and room data.`,
  },
};

export function policyPage(kind: keyof typeof policies) {
  const { title, body } = policies[kind];
  return page(title, `<h1>${title}</h1>${documentMarkdown(body, "docs-body")}`, null);
}

export function docsPage(login: string | null, guide: string) {
  const body = markdownHtml(guide.replace(/^#\s+[^\n]*\n/, ""));
  return page("Lounge guide", `<h1>Lounge guide</h1><div class="docs-body">${body}</div>`, login, 200, true);
}

export function webMessage(title: string, message: string, status: number, login: string | null = null) {
  return page(title, `<h1>${esc(title)}</h1><p class="lead">${esc(message)}</p>
    <a class="primary" href="/rooms">Go to My rooms</a>`, login, status);
}
