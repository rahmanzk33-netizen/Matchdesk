# MatchDesk (Claude version)

MatchDesk helps U.S. job seekers find openings on employer sites. This project contains the website, a Vercel search endpoint, locally served fonts and illustrations, and the PDF export tool. It uses plain HTML, CSS and JavaScript. No frontend build is needed. Searches use Claude, from Anthropic.

## Before public launch

- Identify the legal operator. Add a monitored public contact for privacy requests, appeals and accessibility feedback. Search for “Before public launch” in index.html. Add any other required contact channels and explain how to make and verify requests. Test the inbox and request process.
- Review the notices with counsel against your actual business, audience and provider contracts, including Anthropic as the AI provider. Determine which U.S. state laws apply, including California’s CalOPPA and the CCPA as amended by the CPRA. The draft doesn't establish compliance. Confirm applicable retention periods, recipients, historical disclosures, required request methods, state-specific disclosures and effective dates.
- Verify hosting logs, Anthropic API data handling, web search providers and any other data flows. Check that the statements about no sale, cross-context behavioral advertising, cookies, tracking and privacy signals remain accurate. Only add consent or opt-out controls that operate the relevant technology. Revisit before adding analytics, ads, embeds, accounts or new processors.
- Test keyboard and screen-reader use, responsive layouts, dark mode, PDF output and real job searches in staging. Confirm any quoted search time with real requests. Check linked provider policies and FTC resources periodically.
- Check that you control the domain used in the crawler user agent in api/search.js. The server only opens links that appeared in Claude’s web search results, only over https, only to public internet addresses, and it checks every redirect before following it. Review these protections before public exposure, apply network protections limiting access to public employer destinations, and review provider and employer site terms.
- The in-memory request limit is best effort, specific to each running instance. Set a monthly spend limit (see below) and add a shared rate limiter or hosting protection if needed. Update the privacy notice if storage changes.
- The cookie banner asks visitors to accept or decline. MatchDesk has no optional cookies today, so both answers keep the site working the same way, and the cookie notice says so. If you add analytics, ads or embeds, load them only when `window.matchdeskConsent()` returns `accepted`, and update the notices.
- The illustrations in assets (mark.svg, bay.svg and papers.svg) are simple stand-ins. If you have your original artwork, copy it over these files with the same names.

## Preview and deployment

Open index.html with the files and assets together to review the design and notices. Local files cannot perform live searches. To run searches, use a Vercel project with this folder as its root, the Other framework preset and no build command. Keep the server file under api/search.js. Use a supported Node version, currently configured for Node 24. Check that the plan supports a 300-second function duration.

### Connect Claude

Claude subscriptions (such as Pro) and Claude API usage are billed separately. The site operator pays for API tokens and web search calls. Visitors do not sign into Claude. Check [API pricing](https://platform.claude.com/docs/en/about-claude/pricing) and [API data retention](https://platform.claude.com/docs/en/manage-claude/api-and-data-retention) before going live.

1. In the [Claude Console](https://platform.claude.com/), buy API credits. Create a workspace named MatchDesk, open its Spend limits, and set a monthly limit (for example, $20). Add an email notification below that amount. Leave auto-reload off, or set it to small amounts.
2. Create an API key inside the MatchDesk workspace, so the monthly limit applies to it. In Vercel, open the project’s Settings, then Environment Variables. Save the key as a sensitive server-side variable named `ANTHROPIC_API_KEY`. Keep it out of browser code, chat and the repository.
3. The default model is `claude-haiku-5-5`, Anthropic's fastest and lowest-cost model. Optionally set `CLAUDE_MODEL` to another Claude model that supports the web search tool. Redeploy after setting variables.
4. Test a non-sensitive search in staging. The server allows up to eight web searches during discovery and makes a second request without tools only when postings pass the checks. When credits or the monthly limit run out, visitors see a message that the search budget is used up.
5. Use `node --test` for offline tests with simulated Claude and employer responses.

## Job list (instant search)

MatchDesk keeps its own list of current jobs, so most searches take seconds and cost nothing.

- **data/employers.txt** lists employers, one per line: `Name | link to their job board`. Links can point to Greenhouse, Lever, Ashby, SmartRecruiters or Workday boards, or to any single job on them. Edit it on GitHub to add or remove employers.
- **data/settings.json** sets which states to keep (`"states": ["CA"]`), whether to keep U.S. remote jobs, the maximum job age in days, and a cap per employer.
- **scripts/collect.mjs** reads every employer's public job feed and writes **data/jobs.json** (the list the site searches) and **data/report.json** (which employers worked, and errors for any that didn't).
- **.github/workflows/collect-jobs.yml** runs the collector every night at 2 a.m. Pacific on GitHub's free scheduled jobs, then saves the new list, and Vercel redeploys automatically. To run it right away, open the repository's **Actions** tab, choose **Collect jobs**, and click **Run workflow**.
- The site downloads data/jobs.json and searches it in the visitor's browser, so basic searches don't send their entries anywhere. **Get AI match notes** re-checks the visitor's top jobs live and asks Claude Haiku (`claude-haiku-5-5`, or `CLAUDE_MATCH_MODEL`) to sort them into likely matches and stretch roles, for well under a cent. **Search the wider web** runs the original Claude web search.
- **data/priority-employers.json** lists employers by field (healthcare, hospitality, retail and so on). When a wider AI search matches a field, Claude checks those employers' own careers sites first. Use it for employers without a job feed the collector can read. These files are public on the website, so list company names only.
- The job list grows the repository a little each day. Revisit storage if the list gets very large.

## What happens during a search

1. The form warns against personal details and screens for common email, U.S. phone and formatted Social Security number patterns. It cannot catch every identifier. Visitors can also fill the Skills box from a résumé (PDF, .docx or .txt). The file is read in the browser and never uploaded; common contact lines, and a name on the first line or next to them, are removed, and visitors review the text before searching.
2. The server uses the IP address and request times for a rolling one-hour limit of five attempts per instance. It drops expired timestamps and empty IP entries on subsequent requests. It sends job preferences and the search date to Anthropic’s Claude API for web search and matching.
3. The server checks pages for availability, evidence of an application route and inclusion on the employer’s job list. Only clearly closed jobs are dropped: jobs whose site blocks the check are shown under “Couldn’t check automatically,” and partly checked jobs carry a note. Where supported, it checks employer feeds such as Greenhouse, Lever, Ashby, SmartRecruiters and Workday. Many employer sites block requests from cloud servers; such a posting passes only when its employer feed confirms, live, that it’s open and has a way to apply. Automated checks can miss issues. The server logs each checked site’s name and result (never the visitor’s entries), visible in Vercel under Logs, to help troubleshoot.
4. Claude summarizes the postings. The server filters for recency and deadlines. Open-until-filled roles and listings without dates may appear. Visitors review likely matches, stretch roles and résumé suggestions, and can download a PDF generated in their browser.
5. Reset clears the form and visible results and cancels the pending browser request. It cannot recall data already transmitted. The application maintains no server search history. Third-party provider records, browser restoration and downloaded files are separate.

## Files

- index.html contains the form, results area and all six notices. Each has a linkable fragment such as #privacy, #terms or #cookies.
- style.css and app.js provide responsive styling, notice dialogs, validation, search and PDF export.
- api/search.js is the server-side search function. vercel.json sets response headers and timeout. package.json specifies the Node runtime and ES modules.
- test/search.test.js holds the offline tests.
- assets includes the SVG illustrations and bundled third-party files. Public Sans and Archivo Narrow use the SIL Open Font License. jsPDF 4.2.1 uses the MIT license. PDF.js 6.5.438 (pdf.min.mjs and pdf.worker.min.mjs, used to read PDF résumés) uses the Apache 2.0 license. The license files (ending in -LICENSE.txt) are in assets; keep them with distributions.
