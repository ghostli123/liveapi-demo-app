// Downloads the page's fonts into frontend/vendor/, so that it doesn't depend
// on Google Fonts: a stylesheet there that never answers (e.g. behind a
// firewall) would keep the page blank. The icon fonts are cut down to the icons
// the page uses (a few kB instead of 450). Run `npm run build:fonts` after using
// a new icon and commit the result; frontend/tests/fonts.test.js fails until you
// do. Google Fonts leaves out a name it doesn't know without an error; the
// browser e2e (scripts/browser_e2e.js) catches that.
const fs = require("node:fs");
const path = require("node:path");

const FRONTEND_DIR = path.join(__dirname, "../frontend");
const VENDOR_DIR = path.join(FRONTEND_DIR, "vendor");
const ICON_FONTS = [
    { family: "Material+Icons", file: "material-icons.woff2" },
    // md-icon uses this one too.
    { family: "Material+Symbols+Outlined:opsz,wght,FILL,GRAD@24,400,0,0", file: "material-symbols-outlined.woff2" },
];
// Google Fonts picks the font format by browser; this one gets woff2.
const USER_AGENT = "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/143.0.0.0 Safari/537.36";

// The icon names in index.html and script.js for each entry of ICON_FONTS, sorted
// as Google Fonts requires.
function usedIcons() {
    const page = fs.readFileSync(path.join(FRONTEND_DIR, "index.html"), "utf8");
    const script = fs.readFileSync(path.join(FRONTEND_DIR, "script.js"), "utf8");
    const names = (text, pattern) => [...text.matchAll(pattern)].map((match) => match[1]);
    return [
        [
            ...names(page, /class="material-icons"[^>]*>(\w+)</g),
            ...names(script, /setButtonWithIcon\("\w+", "(\w+)"/g),
        ],
        [
            ...names(page, /class="material-symbols-outlined"[^>]*>(\w+)</g),
            ...names(page, /<md-icon[^>]*>(\w+)</g),
        ],
    ].map((icons) => [...new Set(icons)].sort());
}

async function download(url) {
    const response = await fetch(url, { headers: { "User-Agent": USER_AGENT } });
    if (!response.ok) throw new Error(`${url}: HTTP ${response.status}`);
    return response;
}

async function saveFont(url, file) {
    const font = Buffer.from(await (await download(url)).arrayBuffer());
    fs.writeFileSync(path.join(VENDOR_DIR, file), font);
}

// Roboto comes as one file for each script (Latin, Greek, ...), with all the
// weights; browsers fetch only the files whose characters the page shows.
async function buildRoboto() {
    const url = "https://fonts.googleapis.com/css2?family=Roboto:wght@400..700&display=swap";
    let css = await (await download(url)).text();
    const fonts = [...css.matchAll(/\/\* ([\w-]+) \*\/\s*@font-face {[^}]*url\((https:[^)]+)\) format\('woff2'\)/g)];
    if (!fonts.some(([, script]) => script === "latin")) throw new Error(`Expected a Latin woff2 font in:\n${css}`);
    for (const [, script, fontUrl] of fonts) {
        const file = `roboto-${script}.woff2`;
        await saveFont(fontUrl, file);
        css = css.replace(fontUrl, file);
    }
    return css.trim();
}

async function main() {
    const icons = usedIcons();
    let css = "/* Built by scripts/build_fonts.js; don't edit. Licenses: ROBOTO-LICENSE.txt, ICONS-LICENSE.txt. */\n";
    css += `\n${await buildRoboto()}\n`;
    for (const [i, { family, file }] of ICON_FONTS.entries()) {
        const url = `https://fonts.googleapis.com/css2?family=${family}&icon_names=${icons[i].join(",")}`;
        const fontCss = await (await download(url)).text();
        const fontUrls = [...fontCss.matchAll(/url\((https:[^)]+)\) format\('woff2'\)/g)];
        if (fontUrls.length !== 1) throw new Error(`Expected one woff2 font in:\n${fontCss}`);
        await saveFont(fontUrls[0][1], file);
        css += `\n/* Icons: ${icons[i].join(", ")} */\n${fontCss.replace(fontUrls[0][1], file).trim()}\n`;
    }
    fs.writeFileSync(path.join(VENDOR_DIR, "fonts.css"), css);
}

module.exports = { usedIcons };
if (require.main === module) main();
