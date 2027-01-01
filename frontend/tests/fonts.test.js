const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { usedIcons } = require("../../scripts/build_fonts.js");

const css = fs.readFileSync(path.join(__dirname, "../vendor/fonts.css"), "utf8");

test("the icon fonts hold the icons the page uses", () => {
    const [icons, symbols] = usedIcons();
    assert.ok(icons.includes("stop")); // Only in script.js.
    assert.ok(symbols.includes("mic_off")); // Only in index.html.
    const built = [...css.matchAll(/\/\* Icons: (.*) \*\//g)].map((match) => match[1].split(", "));
    assert.deepEqual(built, [icons, symbols], "run npm run build:fonts and commit the result");
});

// A translated name ("Mikrofon" for "mic") is no icon, and shows as text over the buttons beside it.
// On a custom element (md-icon) Firefox ignores the attribute.
test("the browser's page translation leaves the icons alone", () => {
    const page = fs.readFileSync(path.join(__dirname, "../index.html"), "utf8");
    const icons = page.match(/<[^>]*class="material-[^>]*>|<md-icon\b(?!-)[^>]*>/g);
    assert.deepEqual(icons.filter((tag) => !tag.startsWith("<span ")), []);
    assert.ok(icons.length > 20);
    assert.deepEqual(icons.filter((tag) => !tag.includes('translate="no"')), []);
});

test("every font is served by the app", () => {
    const files = [...css.matchAll(/url\(([^)]+)\)/g)].map((match) => match[1]);
    assert.ok(files.includes("roboto-latin.woff2"));
    for (const file of files) assert.ok(fs.existsSync(path.join(__dirname, "../vendor", file)), file);
});

test("text follows the browser's font size setting", () => {
    const styles = fs.readFileSync(path.join(__dirname, "../styles.css"), "utf8").replace(/\/\*[^]*?\*\//g, "");
    const inPx = [...styles.matchAll(/([^{}]+)\{[^{}]*font-size: \d+px/g)].map((match) => match[1].trim());
    assert.deepEqual(inPx, [".metrics-icon", ".nav-item .material-icons", ".close-button"]); // Icons.
    const page = fs.readFileSync(path.join(__dirname, "../index.html"), "utf8");
    assert.doesNotMatch(page, /font-size: \d+px/);
});
