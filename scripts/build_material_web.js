// Bundles the Material Web components the page uses into frontend/vendor/, so
// the page needs no CDN. Run `npm run build:material` after adding a component
// here or updating @material/web, and commit the result; CI checks that it's
// up to date.
const esbuild = require("esbuild");
const fs = require("node:fs");
const path = require("node:path");

const COMPONENTS = [
    "button/filled-button",
    "button/filled-tonal-button",
    "button/outlined-button",
    "button/text-button",
    "checkbox/checkbox",
    "dialog/dialog",
    "icon/icon",
    "iconbutton/filled-icon-button",
    "iconbutton/icon-button",
    "radio/radio",
    "select/outlined-select",
    "select/select-option",
    "textfield/outlined-text-field",
];
const ROOT = path.join(__dirname, "..");
const VENDOR_DIR = path.join(ROOT, "frontend/vendor");

const entry = `${COMPONENTS.map((name) => `import "@material/web/${name}.js";`).join("\n")}
import { styles } from "@material/web/typography/md-typescale-styles.js";
document.adoptedStyleSheets.push(styles.styleSheet);
`;

const { metafile } = esbuild.buildSync({
    stdin: { contents: entry, resolveDir: ROOT },
    absWorkingDir: ROOT,
    outfile: path.join(VENDOR_DIR, "material-web.js"),
    bundle: true,
    minify: true,
    format: "esm",
    target: "es2022",
    legalComments: "eof",
    metafile: true,
});

// The licenses require their text to come with the code.
const packages = new Set(
    Object.keys(metafile.inputs).flatMap((file) => file.match(/^node_modules\/((?:@[^/]+\/)?[^/]+)/)?.[1] ?? [])
);
const licenses = [...packages].sort().map((name) => {
    const dir = path.join(ROOT, "node_modules", name);
    const { version } = JSON.parse(fs.readFileSync(path.join(dir, "package.json"), "utf8"));
    const file = fs.readdirSync(dir).find((entryName) => /^LICENSE/i.test(entryName));
    if (!file) throw new Error(`${name} has no license file`);
    const text = fs.readFileSync(path.join(dir, file), "utf8").replaceAll("\r\n", "\n").trim();
    return `${name} ${version}\n\n${text}\n`;
});
fs.writeFileSync(path.join(VENDOR_DIR, "LICENSES.txt"), licenses.join(`\n${"-".repeat(80)}\n\n`));
