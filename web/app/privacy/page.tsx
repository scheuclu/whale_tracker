import { pageMetadata } from "@/lib/seo";
import { PRIVACY_UPDATED } from "@/lib/legal";
import { Code, LegalPage, TextLink, type LegalSection } from "../legal";

/**
 * What the site actually collects. Every statement here is checked against
 * the code: `@vercel/analytics` in app/site-analytics.tsx (and the
 * automation check in lib/analytics-filter.ts), next-themes' `theme` key,
 * the portrait loader in next.config.ts, the contact form's stored fields,
 * the CSP in lib/security-headers.ts (which is what makes "no third-party
 * scripts" true), reader sign-in (lib/auth.ts, the cookies it sets, and the
 * account record in lib/subscription-store.ts), the "Email me" box
 * (app/notify-me.tsx, lib/notify.ts) and the emailed-link limits
 * (lib/email-limits.ts), the on-device watchlist (app/account-store.ts) and
 * the digest email (lib/email-digest.ts, Resend), and the embeds other sites
 * can frame (app/embed/, lib/embed.ts: no cookie, no session, framable only
 * under /embed/ per lib/security-headers.ts).
 * Change this page in the same PR as any change to those.
 */

export const metadata = pageMetadata({
  title: "Privacy",
  description:
    "What FatCat Watch collects: cookieless page-view counts, hosting logs, an optional account (your email address and what you follow), and what you send through the contact form. No ad trackers, no third-party scripts.",
  path: "/privacy",
});

const SECTIONS: LegalSection[] = [
  {
    id: "reading",
    title: "When you read the site",
    body: (
      <>
        <p>
          <strong>Page-view counts.</strong> We use Vercel Web Analytics to see which pages are read. It sets no
          cookies and stores nothing in your browser. For each page view it records the page address, the
          referring site, approximate location derived from your IP address (country, region, city), browser,
          operating system, device type and the time. To count a visit once rather than on every click, Vercel
          tells visitors apart with a hash computed from the request, which it discards after 24 hours; we only
          ever see totals. It is not used to identify you or to follow you to other sites. The script is served
          from this domain, and a content blocker that stops it changes nothing about how the site works. Before
          a page view is sent, the page checks in your browser whether the browser&apos;s description of itself
          hangs together (for example, whether the version it names is the one it runs), and a browser driven by
          automation that fails the check sends no page view. The check reads only what your browser tells every
          site, decides on your device and sends nothing anywhere.
        </p>
        <p>
          <strong>Hosting logs.</strong> The site runs on Vercel. Like any web server, it handles your IP
          address, the address you requested, your browser&apos;s user-agent string and the time, in order to
          deliver the page and to keep the service secure: its firewall also looks at the technical fingerprint
          of the encrypted connection to tell automated traffic from browsers, and may show a client it suspects
          a short browser check. Vercel keeps these request logs for a limited time
          (between one hour and 30 days, depending on the hosting plan); we look at them only to fix errors and
          stop abuse.
        </p>
        <p>
          <strong>Embedded charts.</strong> Other websites can show some of our charts and lists in a frame on
          their own pages (an &ldquo;embed&rdquo;, served from <Code>/embed/</Code> on this domain). When you read
          a page with one, your browser loads it from us, so it is counted as a page view exactly as above, with
          the page that embeds it as the referring site, and it appears in our hosting logs. An embed sets no
          cookies, stores nothing in your browser, does not read your sign-in and loads nothing from anyone else;
          clicking its source link is counted, without anything about you. The site that embeds it may collect
          data of its own under its own policy.
        </p>
        <p>
          <strong>Your theme.</strong> If you switch between light and dark mode, the choice is saved in your own
          browser&apos;s local storage under the key <Code>theme</Code>. It never leaves your device.
        </p>
        <p>
          <strong>Your follows.</strong> Following members, tickers and insiders needs an account (below). While
          you are signed in, your browser keeps a copy of what you follow in its local storage
          (<Code>fatcat_watchlist_v1</Code>) so pages can show it at once; signing out clears it.
        </p>
      </>
    ),
  },
  {
    id: "account",
    title: "If you sign in",
    body: (
      <>
        <p>
          Signing in is optional; everything on the site can be read without it. You need it only to follow
          members, tickers and insiders: your follows are kept on your account, on every device, and we can
          email you about them. There is no password: you sign in with Google, or with a link we email you that
          expires after 15 minutes.
        </p>
        <p>
          <strong>&ldquo;Email me&rdquo; on a page.</strong> The box on a member&apos;s, stock&apos;s or
          insider&apos;s page, and the one on the front page, asks only for your address. We email it a link to
          confirm, which works for an hour. Opening it creates your account (or signs you in to it) with what that
          box offered (a page&apos;s box follows that member, stock or insider; the front page&apos;s switches on
          every new congressional filing and the cluster alerts), and switches the daily digest on, even if you
          had unsubscribed before, since that is what you asked for. Nothing about the address is stored, and
          nothing more is sent, unless the link is opened. The confirmation page lasts only a moment, so our
          server counts its two steps (the link opened, the follow confirmed) in the page-view counts above
          itself: with the kind of box (member, stock, insider or the front page&apos;s) and whether the account
          is new, plus the browser and approximate location a page view records, and never your address.
        </p>
        <p>For an account we store, in private storage that is not publicly accessible:</p>
        <ul>
          <li>your email address (the account is keyed by a one-way hash of it);</li>
          <li>the members, tickers and insiders you follow;</li>
          <li>
            your email settings: whether you get the daily digest, every new congressional filing, cluster
            alerts and the weekly roundup, and the date of the last digest we sent (with the newest record in the
            data it covered, so the next one starts there);
          </li>
          <li>when the account was created and last changed;</li>
          <li>
            how it was created (with Google, an email link, or the &ldquo;Email me&rdquo; box, with the page that box
            was on) and, if an existing account first used the box later, when and on which page;
          </li>
          <li>if you use the chat, today&apos;s message and token count (see below).</li>
        </ul>
        <p>
          The person who runs this site can see these records (your address, what you follow, your email
          settings and those dates) on a private admin page, to run the service and answer you if you write.
          Nobody else can, and they are not shared or used for anything else.
        </p>
        <p>
          With Google, we ask only for your email address and whether Google has verified it; we do not receive
          your name, photo, contacts or anything else, and Google learns that you signed in to this site. With
          an email link, the address you type gets one email; no account is stored unless the link is opened.
        </p>
        <p>
          <strong>Limiting emails.</strong> Each emailed link (sign-in or &ldquo;Email me&rdquo;) costs us money and
          could be requested for someone else&apos;s address, so we count them: at most three a day to one address,
          and a fixed number a day in all. For that we keep a one-way hash of each address a link was requested
          for, and how many, for the current day (UTC) only. The address itself is not stored, and the
          record is overwritten the next day and deleted by the next daily email run.
        </p>
        <p>
          <strong>Cookies.</strong> Signing in sets two cookies, both for 30 days: <Code>fcw_session</Code>,
          which proves you are signed in and cannot be read by scripts, and <Code>fcw_signed_in</Code>, which
          only tells the page to load your account. During a Google sign-in, <Code>fcw_oauth</Code> holds a
          one-time check value for up to ten minutes. These are strictly necessary for the sign-in you asked
          for; none is used for analytics or advertising, and signing out removes them.
        </p>
        <p>
          <strong>Emails.</strong> A new account gets a daily digest (at most one a day, and only on days
          something you follow has new filings). Every digest has a one-click unsubscribe link, which stops the
          emails and keeps your account; you can also switch them off on your{" "}
          <TextLink href="/account">dashboard</TextLink>. We send nothing else.
        </p>
        <p>
          <strong>Deleting it.</strong> &ldquo;Delete account&rdquo; on your dashboard removes the record
          immediately. We keep accounts until you delete them.
        </p>
      </>
    ),
  },
  {
    id: "chat",
    title: "If you use the chat",
    body: (
      <>
        <p>
          <TextLink href="/chat">Ask FatCat</TextLink> is for signed-in readers. When you send a question, our
          server sends it to <strong>Google</strong>&apos;s Gemini API together with the conversation so far
          (your earlier questions and the answers in the same chat) and the public disclosure data the answer is
          looked up in. Google writes the answer and sends it back. Nothing else about you goes with it: not
          your email address, your follows or your IP address.
        </p>
        <p>
          We do not store your questions or the answers. The conversation is kept only in your browser tab
          (session storage, <Code>fatcat_chat_v1</Code>) so that it survives following a link and coming back;
          closing the tab, &ldquo;New chat&rdquo; or signing out clears it.
        </p>
        <p>
          To keep the chat free and within a daily limit, we store a counter for your account: the date, how
          many messages you sent that day and how many Gemini tokens they used. It sits next to your account
          record, keyed by the same one-way hash (not your address), is overwritten the next day and is
          deleted with your account. A daily total across all readers (messages, tokens and refused requests)
          is kept without any per-person detail. Our server logs record, for each message, only how long it
          took and how many lookups and tokens it used, never its text.
        </p>
        <p>
          To see what the chat is used for, we also keep a daily tally across all readers of which kinds of
          lookup it made and which public members of Congress and stock tickers those lookups named (for
          example, &ldquo;one member lookup, for P000197&rdquo;). It holds no question, no answer, no search
          words and nothing that says who asked: there is one tally per day for everyone, not one per account.
          The tallies are deleted after about a year.
        </p>
        <p>
          Google handles chat text under its Gemini API terms for paid services: it does not use it to improve
          its products, and keeps it for a limited period to detect abuse; see{" "}
          <TextLink href="https://ai.google.dev/gemini-api/terms">the Gemini API terms</TextLink>. Please do not
          put personal information in your questions; the chat is about public disclosures.
        </p>
      </>
    ),
  },
  {
    id: "not-collected",
    title: "What we do not do",
    body: (
      <ul>
        <li>
          No cookies unless you sign in, and then only the sign-in cookies described above. No newsletter: the
          only emails are the digests you choose.
        </li>
        <li>
          No advertising, no ad networks, no social-media pixels, no fingerprinting, and no third-party scripts:
          the site&apos;s Content Security Policy allows scripts from this domain only.
        </li>
        <li>
          Fonts are bundled with the site, so reading it makes no request to Google Fonts or any other font
          service.
        </li>
        <li>
          Members&apos; official portraits come from the public{" "}
          <TextLink href="https://github.com/unitedstates/images">unitedstates/images</TextLink> project, and
          company logos on ticker pages come from Financial Modeling Prep. Our server fetches and resizes them
          and serves them from this domain, so your browser never contacts those hosts.
        </li>
        <li>
          Share links are ordinary links. Nothing is sent to a social network unless you follow one and post
          from there.
        </li>
        <li>We do not sell, rent or trade personal data, and we do not use it for marketing.</li>
      </ul>
    ),
  },
  {
    id: "api",
    title: "The public API and data files",
    body: (
      <p>
        The <TextLink href="/methodology#machines">read-only API</TextLink>, the MCP server (
        <Code>/api/mcp</Code>), <Code>llms.txt</Code> and the CSV exports need no key or account. If you connect
        your own assistant to the MCP server, what you ask it stays between you and that assistant: we receive
        only its lookups, like any API request. Requests to them appear in the hosting logs like any page request and
        are not tracked any further.
      </p>
    ),
  },
  {
    id: "contact",
    title: "When you contact us",
    body: (
      <>
        <p>If you write to us through the contact form, we store:</p>
        <ul>
          <li>your name, if you give one (it is optional);</li>
          <li>your email address, so we can reply;</li>
          <li>the topic you chose and your message;</li>
          <li>
            a one-way hash of your IP address, used only to limit how many messages can be sent from one place
            in a short time. Your IP address itself is not stored;
          </li>
          <li>when the message arrived and when we dealt with it.</li>
        </ul>
        <p>
          Messages are kept in private storage that is not publicly accessible, and are read only by the person
          who runs this site, who signs in to a private admin page to do so. No sign-in script loads on any
          page. We use your message to answer it and, if it reports an error in
          the data, to fix it. We do not add you to any list, and sending a message does not create an account.
        </p>
        <p>
          The hash of your IP address is made with a secret key, so it cannot be turned back into the address.
          It lets us refuse more than five messages an hour from one place and is not shown even on the admin
          page. If the page-view analytics are running in your browser, they also count that a message was
          sent or refused; that count carries nothing you typed.
        </p>
        <p>
          We keep a message until we have dealt with your request, and afterwards as a record of any correction
          it led to, for no longer than 12 months after it is marked as handled: handled messages older than
          that are deleted, hash included, the next time the inbox is opened. You can ask us to delete yours
          sooner at any time, and we then delete it for good.
        </p>
      </>
    ),
  },
  {
    id: "people-in-the-data",
    title: "The people in the data",
    body: (
      <>
        <p>
          The site republishes public financial disclosures: periodic transaction reports that members of
          Congress file under the STOCK Act, and Form 4 reports that corporate insiders file with the SEC. These
          name public officials and company insiders and are published by the House Clerk, the Senate and the
          SEC so that the public can read them. We reproduce them as filed, for that same purpose.
        </p>
        <p>
          If you think a row misreads its filing, please tell us through the{" "}
          <TextLink href="/contact">contact form</TextLink>. We correct our own reading errors; we do not change
          what was filed. See the <TextLink href="/terms#as-filed">terms</TextLink> for how corrections work.
        </p>
      </>
    ),
  },
  {
    id: "providers",
    title: "Who processes data for us",
    body: (
      <ul>
        <li>
          <strong>Vercel Inc.</strong> hosts the site, runs the page-view analytics, keeps the hosting logs and
          stores accounts and contact-form messages in private storage. Vercel is a US company, and data it handles may be
          processed in the United States; see{" "}
          <TextLink href="https://vercel.com/legal/privacy-policy">Vercel&apos;s privacy policy</TextLink>.
        </li>
        <li>
          <strong>Resend</strong> delivers the sign-in emails and digests, so it handles your email address and
          the content of those emails; see{" "}
          <TextLink href="https://resend.com/legal/privacy-policy">Resend&apos;s privacy policy</TextLink>.
        </li>
        <li>
          <strong>Google</strong>, only if you choose &ldquo;Continue with Google&rdquo;, confirms your email
          address; see <TextLink href="https://policies.google.com/privacy">Google&apos;s privacy policy</TextLink>.
        </li>
        <li>
          <strong>Google</strong> also answers chat questions, only if you use the chat: its Gemini API receives
          the conversation (see <TextLink href="#chat">If you use the chat</TextLink>).
        </li>
        <li>
          The admin page uses the same sign-in as readers (Google or an emailed link), so no other provider is
          involved and none receives anything about readers.
        </li>
        <li>
          <strong>GitHub</strong> hosts the code and the disclosure database. No reader, account or contact data
          is stored there.
        </li>
      </ul>
    ),
  },
  {
    id: "your-rights",
    title: "Your choices and rights",
    body: (
      <>
        <p>
          You can ask to see, correct or delete anything you have sent us, or object to how we use it, through
          the <TextLink href="/contact">contact form</TextLink>. Use the email address you wrote from, so we can
          match the request to your message. We answer within 30 days. If you have an account, you can delete
          it yourself at any time from the <TextLink href="/account">dashboard</TextLink>.
        </p>
        <p>
          Page-view counts are aggregated and cannot be traced back to you, so there is nothing in them to look
          up or delete. If you are in the EU, the UK or another place with data-protection law, you also have the
          right to complain to your local data-protection authority.
        </p>
      </>
    ),
  },
  {
    id: "changes",
    title: "Changes to this policy",
    body: (
      <p>
        When what the site collects changes, this page changes with it and the date at the top moves. A change
        that uses data you already sent us in a new way will not apply to that data without your agreement.
      </p>
    ),
  },
];

export default function PrivacyPage() {
  return (
    <LegalPage
      title="Privacy"
      subtitle="What this site collects about you, why, and for how long. Short, because it is not much."
      updated={PRIVACY_UPDATED}
      summary={
        <>
          Readers need no account and get no cookies. We count page views with a cookieless analytics tool and
          see only totals, and the host keeps short-lived request logs. If you choose to sign in, we keep your
          email address and what you follow so we can email you about it, until you delete the account. If you
          use the{" "}
          <TextLink href="/contact">contact form</TextLink>, we keep what you send so we can answer it, and
          delete it within 12 months of dealing with it. There are no ad trackers or third-party scripts.
        </>
      }
      sections={SECTIONS}
    />
  );
}
