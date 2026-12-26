# HSST public website design system

The public website serves small-business owners, nonprofit leaders, and people seeking practical technology support. Preserve its recognizable artwork and navy, blue, and orange identity. Use clear type, calm surfaces, and predictable controls.

## Sources and scope

- `css/styles.css` is the public stylesheet. It imports `css/tokens.css` and `src/styles/components/_buttons.css` as the shared token and control sources.
- `src/scripts/site-pages.js` defines the shipped public pages. The Vite public-pages plugin injects the shared header and footer from `src/components/`.
- The separate CRM, retired forms outside the release inventory, and unused legacy modular styles are outside this pass. Do not add a second stylesheet entry point or switch the public pages to the legacy theme.
- The public theme remains dark regardless of operating-system appearance. The older light-mode OKLCH proposal is not the public site's implementation.

## Color, type, and spacing

Use tokens rather than new literal values for shared components. Navy `#060d18` is the page background; `#0c1526` and `#111e35` distinguish surfaces. Text is `#f0f4ff`, supporting text is `#b9c8dd`, and inline links are `#93c5fd`. Primary actions use `#2563eb` with white text; hover uses `#1d4ed8`. Orange remains a restrained brand accent rather than a second primary-action color.

The font stack is Avenir Next, Avenir, Segoe UI, then sans-serif. Use the same stack for labels and controls. Page titles use `--text-title`, service section headings use `--text-section`, and the homepage retains its own display composition. Keep body text readable with generous line height and reading widths near 65 characters.

Content frames have a 1200px maximum; gutters scale from 20px to 40px. Major section spacing scales from 48px to 80px. Dense forms and legal content may use smaller internal spacing. Cards use quiet solid surfaces and borders; dropdowns may use elevation to distinguish their interaction layer.

## Controls and links

- `.btn.btn-primary`: the main action, blue fill, white text.
- `.btn.btn-outline`: supporting action, neutral border, transparent background.
- `.btn.btn-text` or `.panel-cta`: underlined text action. The legacy `.btn-secondary` name uses the outline treatment.
- Standard buttons have a 48px minimum height, 8px corners, and 24px horizontal padding. `.btn-compact` is at least 44px high; `.btn-block` fills its container. Allow long labels to wrap without clipping.
- Use anchors for destinations and buttons for actions. Inline prose links are underlined; navigation and linked image cards have their own appropriate treatment.
- Focus uses a visible 3px outline. Disabled native buttons remain legible; loading buttons use `aria-busy`. An anchor marked `aria-disabled` still needs behavior that prevents activation if used.
- Hover changes color or border. Do not add shimmer, scale, or glow to shared controls. Respect reduced-motion preferences.

## Verification

Inspect every shipped public page at 390px, 768px, and 1440px, and check overflow at 320px. Verify shared controls, mobile navigation, focus, form states, and legibility. Run the public build, public-page unit checks, design consistency tests, and applicable existing responsive and inquiry tests. Mock submissions and block third-party requests in visual tests.

Preserve real content, service prices, destinations, analytics, and existing work. Deployment is a separate action.
