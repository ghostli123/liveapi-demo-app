const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { usedIcons } = require("../../scripts/build_icon_fonts.js");

test("the icon fonts hold the icons the page uses", () => {
    const [icons, symbols] = usedIcons();
    assert.ok(icons.includes("stop")); // Only in script.js.
    assert.ok(symbols.includes("mic_off")); // Only in an md-icon.
    const css = fs.readFileSync(path.join(__dirname, "../vendor/icons.css"), "utf8");
    const built = [...css.matchAll(/\/\* Icons: (.*) \*\//g)].map((match) => match[1].split(", "));
    assert.deepEqual(built, [icons, symbols], "run npm run build:icons and commit the result");
});
