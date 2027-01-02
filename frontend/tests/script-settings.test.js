// script.js: Saved settings, environment and model choices, and the settings controls.
const test = require("node:test");
const assert = require("node:assert/strict");
const { fakeElement, fakeStorage, loadApp, loadSession, recordChat } = require("./script-helpers");

test("disabling a Material select also sets aria-disabled, so axe treats it as inactive", () => {
    const { context, element } = loadApp();
    const scheduling = element("fcScheduling");
    element("toolBehavior").value = "BLOCKING";
    context.toggleSchedulingDisable();
    assert.equal(scheduling.disabled, true);
    assert.equal(scheduling.attributes["aria-disabled"], "true");
    element("toolBehavior").value = "NON_BLOCKING";
    context.toggleSchedulingDisable();
    assert.equal(scheduling.disabled, false);
    assert.equal(scheduling.attributes["aria-disabled"], "false");

    context.AppUI.setSelectDisabled("s2stTargetLanguage", false);
    assert.equal(element("s2stTargetLanguage").attributes["aria-disabled"], "false");
    context.AppUI.setSelectDisabled("missing", true); // No element: no throw.
});

test("a control that hides itself passes on the keyboard focus, and only if it has it", () => {
    const { context, element, document } = loadSession();
    context.micOffBtnClick(); // Not focused, e.g. "Start speaking" turning the mic on.
    assert.equal(document.activeElement, null);
    for (const [hides, takesFocus, act] of [
        ["micBtn", "micOffBtn", context.micBtnClick],
        ["micOffBtn", "micBtn", context.micOffBtnClick],
        ["fcRemove", "fcUploadBtn", context.removeFunctionDeclarations],
        ["avatarStockLink", "avatarSampleLink", context.useStockAvatar],
    ]) {
        element(hides).focus();
        act();
        assert.equal(element(hides).hidden, true);
        assert.equal(document.activeElement, element(takesFocus), `after ${hides}`);
    }
    // The mic is on again; one that stops by itself leaves the focus alone.
    element("text-message").focus();
    context.AppState.liveAudioInputManager.onMicrophoneEnded();
    assert.equal(element("micBtn").hidden, true);
    assert.equal(document.activeElement, element("text-message"));
});

test("the metrics icon toggles its panel from the keyboard and closes on Escape or focus leaving", () => {
    const { context, element, document } = loadApp();
    const icon = element("metrics-icon");
    const panel = element("metrics-panel");
    const container = fakeElement("metrics-container");
    container.contains = (node) => node === container || node === icon || node === panel;
    icon.parentElement = container;
    context.initDOMEventListeners();
    const fire = (target, type, props = {}) => {
        const event = { defaultPrevented: false, preventDefault() { this.defaultPrevented = true; }, ...props };
        for (const listener of target.listeners[type] || []) listener(event);
        return event;
    };
    const isOpen = () => panel.classList.contains("open");
    assert.equal(isOpen(), false);

    assert.equal(fire(icon, "keydown", { key: "Enter" }).defaultPrevented, true);
    assert.equal(isOpen(), true);
    assert.equal(icon.attributes["aria-expanded"], "true");
    // Space toggles too, without scrolling the page.
    assert.equal(fire(icon, "keydown", { key: " " }).defaultPrevented, true);
    assert.equal(isOpen(), false);
    assert.equal(icon.attributes["aria-expanded"], "false");
    assert.equal(fire(icon, "keydown", { key: "Tab" }).defaultPrevented, false);
    assert.equal(isOpen(), false);

    fire(icon, "click");
    assert.equal(isOpen(), true);
    // Escape from inside the panel closes it and puts focus back on the icon.
    document.activeElement = panel;
    assert.equal(fire(container, "keydown", { key: "Escape" }).defaultPrevented, true);
    assert.equal(isOpen(), false);
    assert.equal(document.activeElement, icon);
    // With the panel closed, Escape is left to others.
    assert.equal(fire(container, "keydown", { key: "Escape" }).defaultPrevented, false);

    fire(icon, "click");
    fire(container, "focusout", { relatedTarget: panel }); // Selecting the session ID.
    assert.equal(isOpen(), true);
    fire(container, "focusout", { relatedTarget: element("text-message") });
    assert.equal(isOpen(), false);
    fire(icon, "click");
    fire(container, "focusout", { relatedTarget: null }); // A click on the page background.
    assert.equal(isOpen(), false);
});

const SETTINGS_KEY = "liveapi-demo-settings";

/** Loads the app with the page's transport and environment selects and restores `storage`. */
async function loadWithSettings(storage, page) {
    const app = loadApp({ localStorage: storage }, page);
    const select = (id, value, values) =>
        Object.assign(app.element(id), { value, options: values.map((v) => ({ value: v })) });
    select("transportMode", "webrtc", ["webrtc", "websocket"]);
    select("envApiHost", "autopush", ["autopush", "prod", "prod-us-rep"]);
    app.element("liveApiModel").value = "gemini-3.1-flash-live-preview-04-2026";
    await app.context.restoreSettings();
    return app;
}

test("a voice saved in lowercase by an earlier version stays picked", async () => {
    for (const [saved, restored] of [["kore", "Kore"], ["Kore", "Kore"], ["retired", "Puck"]]) {
        const app = loadApp({ localStorage: fakeStorage(new Map([[SETTINGS_KEY, JSON.stringify({ voiceName: saved })]])) });
        Object.assign(app.element("voiceName"), { value: "Puck", options: [{ value: "Puck" }, { value: "Kore" }] });
        await app.context.restoreSettings();
        assert.equal(app.element("voiceName").value, restored, saved);
    }
});

test("an interval saved as an earlier default gives way to the new one, unless picked since", async () => {
    const load = async (saved) => {
        const storage = fakeStorage(new Map([[SETTINGS_KEY, JSON.stringify(saved)]]));
        const app = loadApp({ localStorage: storage });
        app.element("audioInterval").value = "40"; // As in index.html.
        app.element("videoInterval").value = "1000";
        await app.context.restoreSettings();
        app.context.saveSettings();
        const values = [app.element("audioInterval").value, app.element("videoInterval").value];
        return { storage, values };
    };
    assert.deepEqual((await load({ audioInterval: "200", videoInterval: "400" })).values, ["40", "1000"]);
    assert.deepEqual((await load({ audioInterval: "100", videoInterval: "500" })).values, ["100", "500"]);
    // Version 2 had the new audio default, but not yet the video one.
    const version2 = { version: 2, audioInterval: "200", videoInterval: "400" };
    assert.deepEqual((await load(version2)).values, ["200", "1000"]);

    // Picked in this version: they stay, also after another reload.
    const { storage } = await load({});
    const picked = { ...JSON.parse(storage.getItem(SETTINGS_KEY)), audioInterval: "200", videoInterval: "400" };
    assert.deepEqual((await load(picked)).values, ["200", "400"]);
});

test("leaving a WebSocket-only environment returns to the default or restored transport", async () => {
    const storage = fakeStorage();
    const { context, element } = await loadWithSettings(storage);
    const switchTo = (env) => {
        element("envApiHost").value = env;
        context.handleEnvironmentChange();
        return element("transportMode").value;
    };
    // WebRTC is the default; the user never picked it, so no change event fired.
    assert.equal(switchTo("prod"), "websocket");
    assert.equal(switchTo("autopush"), "webrtc");

    // The choice also survives a reload while a WebSocket-only environment is selected.
    switchTo("prod");
    const saved = JSON.parse(storage.getItem(SETTINGS_KEY));
    assert.equal(saved.transportMode, "websocket");
    assert.equal(saved.preferredTransport, "webrtc");
    const reloaded = await loadWithSettings(fakeStorage(storage.items));
    assert.equal(reloaded.element("envApiHost").value, "prod");
    assert.equal(reloaded.element("transportMode").value, "websocket");
    reloaded.element("envApiHost").value = "prod-us-rep";
    reloaded.context.handleEnvironmentChange();
    assert.equal(reloaded.element("transportMode").value, "webrtc");
});

test("?mock in the address picks the mock, whatever was saved; without it the menu has no mock", async () => {
    const load = async (search, storage) => {
        const window = { addEventListener() {}, location: { protocol: "http:", host: "localhost:1234", search } };
        const app = loadApp({ window, localStorage: storage });
        const menu = Object.assign(app.element("envApiHost"), {
            value: "prod-us-rep",
            options: [{ value: "prod-us-rep" }, { value: "prod" }],
            append: (option) => menu.options.push(option),
        });
        await app.context.restoreSettings();
        return { ...app, menu, listed: () => menu.options.map(({ value }) => value).join() };
    };
    const storage = fakeStorage(new Map([[SETTINGS_KEY, JSON.stringify({ envApiHost: "prod" })]]));
    const mock = await load("?mock", storage);
    assert.equal(mock.menu.value, "autopush-common");
    assert.equal(mock.listed(), "prod-us-rep,prod,autopush-common");

    mock.menu.value = "prod-us-rep"; // As "Reset all settings" leaves it.
    mock.context.settingsReplaced();
    assert.equal(mock.menu.value, "autopush-common");
    assert.equal(mock.listed(), "prod-us-rep,prod,autopush-common");

    // The page without "?mock" still has its own settings.
    const plain = await load("", storage);
    assert.equal(plain.menu.value, "prod");
    assert.equal(plain.listed(), "prod-us-rep,prod");
});

test("on the mock, no model moves to a real endpoint", async () => {
    const { context, element } = await loadWithSettings(fakeStorage());
    element("envApiHost").value = "autopush-common";
    element("location").value = "us";
    for (const model of ["gemini-3.5-live-early-exp", "gemini-4-live-translate", "gemini-live-2.5-flash-native-audio"]) {
        element("liveApiModel").value = model;
        context.syncWithModel();
        assert.equal(`${element("envApiHost").value},${element("location").value}`, "autopush-common,us", model);
    }
});

test("?mock and the normal page don't see each other's conversation", async () => {
    const sessionStorage = fakeStorage();
    const load = async (search) => {
        const window = { addEventListener() {}, location: { protocol: "http:", host: "localhost:1234", search } };
        const app = loadApp({ window, sessionStorage });
        await app.context.restoreSettings();
        return app;
    };
    const mock = await load("?mock");
    mock.element("handle").value = "from the mock";
    mock.context.saveHandle();
    assert.equal((await load("?mock")).element("handle").value, "from the mock");
    assert.ok(!(await load("")).element("handle").value);
});

test("a model that only us-central1 serves switches prod-us-rep to prod, and so to the WebSocket", async () => {
    const storage = fakeStorage(
        new Map([[SETTINGS_KEY, JSON.stringify({ envApiHost: "prod-us-rep", transportMode: "webrtc" })]])
    );
    const { context, element } = await loadWithSettings(storage);
    element("location").value = "europe-west4";
    element("liveApiModel").value = "gemini-3.5-live-early-exp";
    context.syncWithModel();

    assert.equal(element("location").value, "us-central1");
    assert.equal(element("envApiHost").value, "prod");
    assert.equal(element("transportMode").value, "websocket");
    const saved = JSON.parse(storage.getItem(SETTINGS_KEY));
    assert.equal(saved.envApiHost, "prod");
    assert.equal(saved.transportMode, "websocket");
    assert.equal(saved.preferredTransport, "webrtc");

    // Another model goes back to the endpoint from before.
    const left = await loadWithSettings(fakeStorage(new Map(storage.items)));
    left.element("liveApiModel").value = "gemini-3.8-live";
    left.context.syncWithModel();
    assert.equal(left.element("location").value, "europe-west4");
    assert.equal(left.element("envApiHost").value, "prod-us-rep");
    assert.equal(left.element("transportMode").value, "webrtc");

    // Switching back to prod-us-rep (even after a reload) restores webrtc.
    const reloaded = await loadWithSettings(fakeStorage(storage.items));
    assert.equal(reloaded.element("envApiHost").value, "prod");
    assert.equal(reloaded.element("transportMode").value, "websocket");
    reloaded.element("envApiHost").value = "prod-us-rep";
    reloaded.context.handleEnvironmentChange();
    assert.equal(reloaded.element("transportMode").value, "webrtc");

    // Works before restoreSettings populates preferredTransport too.
    const fresh = loadApp({ localStorage: fakeStorage() });
    fresh.element("envApiHost").value = "prod-us-rep";
    fresh.element("transportMode").value = "webrtc";
    fresh.element("liveApiModel").value = "gemini-3.5-live-early-exp";
    fresh.context.syncWithModel();
    assert.equal(fresh.element("envApiHost").value, "prod");
    assert.equal(fresh.element("transportMode").value, "websocket");
    assert.equal(fresh.context.AppState.preferredTransport, "webrtc");
});

test("the language menus name every language they offer, once", () => {
    let load = () => {};
    const { element } = loadApp({
        window: {
            location: { protocol: "https:", host: "localhost" },
            addEventListener: (type, handler) => type === "DOMContentLoaded" && (load = handler),
        },
        navigator: {},
        requestAnimationFrame: () => 0,
    });
    for (const [id, count] of [["voiceLocale", 80], ["translatorLanguage", 78]]) { // en-US is in index.html.
        element(id).append = (...options) => (element(id).offered = options);
        load();
        const offered = element(id).offered.map(({ value, children }) => [value, children[0].textContent]);
        assert.equal(new Set(offered.map(([code]) => code)).size, count);
        assert.equal(offered.length, count);
        // Intl gives an unknown code back as its name.
        assert.deepEqual(offered.filter(([code, text]) => text === `${code} (${code})`), []);
    }
});

test("the translation model goes to its own endpoint, and leaving it goes back, also after a reload", async () => {
    const translator = "gemini-4-live-translate";
    const load = async (items) => {
        const app = await loadWithSettings(fakeStorage(items));
        const { context, element } = app;
        const pick = (id, value) => {
            element(id).value = value;
            context[id === "liveApiModel" ? "syncWithModel" : "handleEnvironmentChange"]();
        };
        const endpoint = () => ["envApiHost", "location", "transportMode"].map((id) => element(id).value).join();
        return { ...app, pick, endpoint, items: context.localStorage.items };
    };
    const saved = { envApiHost: "prod-us-rep", location: "us", transportMode: "webrtc", liveApiModel: "gemini-3.8-live" };
    const app = await load(new Map([[SETTINGS_KEY, JSON.stringify(saved)]]));
    app.pick("liveApiModel", translator);
    assert.equal(app.endpoint(), "prod,global,websocket");
    const own = ["translatorLanguage", "translatorVoice", "echoTargetLanguageRow"];
    const translationSettings = ({ element }) => ["s2stTargetLanguage", ...own].filter((id) => !element(id).hidden);
    assert.deepEqual(translationSettings(app), own);
    assert.equal(app.element("voiceName").disabled, true);
    app.context.syncWithModel(); // As Connect does.

    const reloaded = await load(new Map(app.items));
    assert.equal(reloaded.element("voiceName").disabled, true);
    reloaded.pick("liveApiModel", "gemini-3.8-live");
    assert.equal(reloaded.endpoint(), "prod-us-rep,us,webrtc");
    assert.deepEqual(translationSettings(reloaded), ["s2stTargetLanguage"]);
    assert.equal(reloaded.element("voiceName").disabled, false);

    // Another environment has another model.
    app.pick("envApiHost", "autopush");
    assert.equal(app.element("liveApiModel").value, "gemini-3.1-flash-live-preview-04-2026");
    assert.equal(app.endpoint(), "autopush,us,webrtc");
});

test("the model that only single regions serve leaves the multi-region endpoint, and another one goes back", async () => {
    const model = "gemini-live-2.5-flash-native-audio";
    const load = async (settings) => {
        const app = await loadWithSettings(fakeStorage(new Map([[SETTINGS_KEY, JSON.stringify(settings)]])));
        const endpoint = () => ["envApiHost", "location", "transportMode"].map((id) => app.element(id).value).join();
        const pick = (value) => {
            app.element("liveApiModel").value = value;
            app.context.syncWithModel();
            return endpoint();
        };
        return { ...app, endpoint, pick };
    };
    const saved = { envApiHost: "prod-us-rep", location: "us", transportMode: "webrtc", liveApiModel: "gemini-3.8-live" };
    const app = await load(saved);
    assert.equal(app.pick(model), "prod,us-central1,websocket");
    assert.equal(app.pick("gemini-3.8-live"), "prod-us-rep,us,webrtc");

    // Saved by a page that left the endpoint as it was.
    assert.equal((await load({ ...saved, liveApiModel: model })).endpoint(), "prod,us-central1,websocket");

    // An endpoint that has the model stays.
    const europe = await load({ ...saved, envApiHost: "prod", location: "europe-west4" });
    assert.equal(europe.pick(model), "prod,europe-west4,websocket");
    assert.equal(europe.pick("gemini-3.8-live"), "prod,europe-west4,websocket");

    // Another multi-region environment has another model.
    app.pick(model);
    app.element("envApiHost").value = "staging-us-rep";
    app.context.handleEnvironmentChange();
    assert.equal(app.element("liveApiModel").value, "gemini-3.1-flash-live-preview-04-2026");
    assert.equal(app.endpoint(), "staging-us-rep,us,webrtc");
});

test("restoreSettings reconciles a saved WebSocket-only environment with webrtc transport", async () => {
    const storage = fakeStorage(
        new Map([[SETTINGS_KEY, JSON.stringify({ envApiHost: "prod", transportMode: "webrtc" })]])
    );
    const { context, element } = await loadWithSettings(storage);

    assert.equal(element("envApiHost").value, "prod");
    assert.equal(element("transportMode").value, "websocket");
    const saved = JSON.parse(storage.getItem(SETTINGS_KEY));
    assert.equal(saved.transportMode, "websocket");
    assert.equal(saved.preferredTransport, "webrtc");

    element("envApiHost").value = "prod-us-rep";
    context.handleEnvironmentChange();
    assert.equal(element("transportMode").value, "webrtc");
});

test("an unknown saved response type keeps the page's default selected", async () => {
    const radios = ["VIDEO", "AUDIO", "TEXT"].map((value) => ({
        ...fakeElement(`${value}-radio`),
        value,
        checked: value === "VIDEO",
    }));
    const storage = fakeStorage(new Map([[SETTINGS_KEY, JSON.stringify({ responseModality: "IMAGE" })]]));
    const { context } = loadApp({ localStorage: storage }, { radios });
    await context.restoreSettings();
    assert.deepEqual(
        radios.map((radio) => radio.checked),
        [true, false, false]
    );
    assert.equal(JSON.parse(storage.getItem(SETTINGS_KEY)).responseModality, "VIDEO");

    // A response type the page offers is still restored.
    storage.setItem(SETTINGS_KEY, JSON.stringify({ responseModality: "TEXT" }));
    await loadApp({ localStorage: storage }, { radios }).context.restoreSettings();
    assert.deepEqual(
        radios.map((radio) => radio.checked),
        [false, false, true]
    );
});

test("menus that depend on a control the browser restored by itself match it", async () => {
    const { context, element } = loadApp();
    element("toolBehavior").value = "NON_BLOCKING";
    element("enableS2ST").checked = true;
    element("fcScheduling").disabled = element("s2stTargetLanguage").disabled = true; // As in index.html.
    await context.restoreSettings();
    assert.equal(element("fcScheduling").disabled, false);
    assert.equal(element("s2stTargetLanguage").disabled, false);
});

test("only the menu whose language the setup uses can be changed", async () => {
    const { context, element } = await loadWithSettings(fakeStorage());
    const pickModel = (model) => {
        element("liveApiModel").value = model;
        context.syncWithModel();
    };
    const translate = (checked) => {
        element("enableS2ST").checked = checked;
        context.syncLanguageMenus();
    };
    const usable = () => ["voiceLocale", "s2stTargetLanguage"].filter((id) => !element(id).disabled).join();
    assert.equal(usable(), "voiceLocale");
    translate(true);
    assert.equal(usable(), "s2stTargetLanguage");
    // The translation model has no locale, whatever the checkbox says.
    pickModel("gemini-4-live-translate");
    assert.equal(element("voiceLocale").disabled, true);
    pickModel("gemini-3.8-live");
    assert.equal(usable(), "s2stTargetLanguage");
    translate(false);
    assert.equal(usable(), "voiceLocale");
    pickModel("gemini-4-live-translate");
    assert.equal(element("voiceLocale").disabled, true);
});

test("the settings of the speech detection can be changed only while it is on", async () => {
    const storage = fakeStorage(new Map([[SETTINGS_KEY, JSON.stringify({ disableDetection: true, endPause: "800" })]]));
    const { context, element } = await loadWithSettings(storage);
    const ids = ["startSensitivity", "endSensitivity", "endPause"];
    const disabled = () => ids.map((id) => element(id).disabled);
    assert.deepEqual(disabled(), [true, true, true]); // Also after a reload.
    assert.equal(element("endPause").value, "800"); // Kept for when it is on again.
    element("disableDetection").checked = false;
    context.syncDetectionSettings();
    assert.deepEqual(disabled(), [false, false, false]);
});

test("the preset voice and the bitrates can be changed only while the setup uses them", async () => {
    const radios = ["VIDEO", "AUDIO"].map((value) => ({ ...fakeElement(`${value}-radio`), value }));
    const saved = JSON.stringify({ responseModality: "AUDIO", videoBitrate: "500000" });
    const { context, element } = await loadWithSettings(fakeStorage(new Map([[SETTINGS_KEY, saved]])), { radios });
    const usable = () => ["voiceName", "audioBitrate", "videoBitrate"].filter((id) => !element(id).disabled).join();
    assert.equal(usable(), "voiceName"); // Also after a reload.
    assert.equal(element("videoBitrate").value, "500000"); // Kept for the next avatar.
    [radios[0].checked, radios[1].checked] = [true, false];
    for (const listener of radios[0].listeners.change) listener();
    assert.equal(usable(), "voiceName,audioBitrate,videoBitrate");
    const pickModel = (model) => {
        element("liveApiModel").value = model;
        context.syncWithModel();
    };
    pickModel("gemini-live-2.5-flash-native-audio"); // It has no avatar.
    assert.equal(usable(), "voiceName");
    pickModel("gemini-4-live-translate");
    assert.equal(usable(), "");
    // Leaving the model doesn't bring back a voice that the branded one replaces.
    context.addBrandedVoice("Ann", "UklGRg==");
    pickModel("gemini-3.8-live");
    assert.equal(usable(), "audioBitrate,videoBitrate");
    element("voice-dropdown").value = "";
    context.selectBrandedVoice();
    assert.equal(usable(), "voiceName,audioBitrate,videoBitrate");
});

test("a right-to-left draft the browser restored by itself keeps its direction", async () => {
    const { context, element } = loadApp();
    element("text-message").value = "\u0645\u0631\u062d\u0628\u0627"; // "Marhaba".
    await context.restoreSettings();
    assert.equal(element("text-message").textDirection, "rtl");
});

test("settings of every kind come back after a reload, with what depends on them", async () => {
    const storage = fakeStorage();
    const app = await loadWithSettings(storage);
    app.element("toolBehavior").value = "NON_BLOCKING";
    app.element("enableS2ST").checked = true;
    app.element("s2stTargetLanguage").value = "de";
    app.element("videoBitrate").value = "500000";
    app.element("resumption").checked = false;
    // Reloaded while still typing: no change event has put the interval in range.
    app.element("videoInterval").value = "7";
    app.element("handle").value = "an-old-session";
    for (const listener of app.element("videoInterval").listeners.input) listener();

    const { element } = await loadWithSettings(fakeStorage(storage.items));
    assert.equal(element("toolBehavior").value, "NON_BLOCKING");
    assert.equal(element("fcScheduling").disabled, false);
    assert.equal(element("enableS2ST").checked, true);
    assert.equal(element("s2stTargetLanguage").value, "de");
    assert.equal(element("s2stTargetLanguage").disabled, false);
    assert.equal(element("videoBitrate").value, "500000");
    assert.equal(element("resumption").checked, false);
    assert.equal(element("videoInterval").value, "100");
    assert.notEqual(element("handle").value, "an-old-session"); // It belongs to one conversation.
});

test("each tab keeps its own settings over a reload; a new one gets those changed last", async () => {
    const shared = fakeStorage();
    const open = async (tab) => {
        const app = loadApp({ localStorage: shared, sessionStorage: tab });
        await app.context.restoreSettings();
        const instructions = app.element("systemInstructions");
        return {
            instructions,
            type: (text) => {
                instructions.value = text;
                for (const listener of instructions.listeners.input) listener();
            },
        };
    };
    const [first, second] = [fakeStorage(), fakeStorage()];
    (await open(first)).type("Answer in French.");
    const other = await open(second);
    assert.equal(other.instructions.value, "Answer in French.");
    other.type("Answer in German.");

    assert.equal((await open(first)).instructions.value, "Answer in French.");
    // The reload changed no setting, so it isn't the last change.
    assert.equal((await open(fakeStorage())).instructions.value, "Answer in German.");
});

test("Reset all settings goes back to the page's defaults, once confirmed", async () => {
    const storage = fakeStorage();
    const radios = ["VIDEO", "AUDIO"].map((value) => ({ ...fakeElement(`${value}-radio`), value }));
    const asked = [];
    let answer = false;
    const { context, element, document } = loadApp(
        { localStorage: storage, confirm: (message) => asked.push(message) && answer },
        { radios }
    );
    document.querySelector = (selector) => (selector.startsWith("#") ? element(selector.slice(1)) : null);
    // As Material's controls do: back to the attributes in index.html.
    const control = (id, key, initial) => {
        const target = radios.find((radio) => radio.id === id) || element(id);
        target[key] = initial;
        target.formResetCallback = () => {
            target[key] = initial;
        };
    };
    for (const id of [...context.PERSISTED_FIELDS, ...context.DEVICE_MENUS]) control(id, "value", "");
    for (const id of context.PERSISTED_CHECKBOXES) control(id, "checked", false);
    control("transportMode", "value", "webrtc");
    control("envApiHost", "value", "prod-us-rep");
    control("toolBehavior", "value", "BLOCKING");
    control("audioInterval", "value", "40");
    control("videoInterval", "value", "400");
    control("enableAvatarMode", "checked", true);
    control("VIDEO-radio", "checked", true);
    control("AUDIO-radio", "checked", false);
    context.initDOMEventListeners();
    await context.restoreSettings();
    const defaults = storage.getItem(SETTINGS_KEY);

    element("envApiHost").value = "prod"; // WebSocket only.
    context.handleEnvironmentChange();
    context.AppState.preferredTransport = "websocket";
    element("toolBehavior").value = "NON_BLOCKING";
    element("enableS2ST").checked = true;
    element("enableAvatarMode").checked = false;
    element("systemInstructions").value = "\u0645\u0631\u062d\u0628\u0627"; // Arabic
    [radios[0].checked, radios[1].checked] = [false, true];
    element("handle").value = "a-conversation";
    element("micBtn").hidden = true; // The mic is off.
    element("audioSource").value = "headset";
    for (const listener of element("audioSource").listeners.change) listener();
    context.settingsReplaced("websocket");
    const changed = storage.getItem(SETTINGS_KEY);
    assert.notEqual(changed, defaults);
    assert.equal(element("systemInstructions").textDirection, "rtl");

    const click = () => element("resetSettingsBtn").listeners.click.forEach((listener) => listener());
    click();
    assert.equal(asked.length, 1);
    assert.equal(storage.getItem(SETTINGS_KEY), changed);

    answer = true;
    click();
    assert.equal(storage.getItem(SETTINGS_KEY), defaults);
    assert.equal(element("audioSource").value, "");
    assert.equal(context.AppState.preferredTransport, "webrtc");
    assert.equal(element("fcScheduling").disabled, true);
    assert.equal(element("s2stTargetLanguage").disabled, true);
    assert.equal(element("video-preview-container").classList.contains("avatar-mode"), true);
    assert.equal(element("systemInstructions").textDirection, "");
    assert.equal(element("handle").value, "a-conversation"); // Not a remembered setting.
});

test("the first setting changed during a session says that it applies from the next connection", () => {
    const { context, element, document } = loadSession();
    const sidebar = fakeElement("");
    document.querySelector = (selector) => (selector === ".right-sidebar" ? sidebar : null);
    context.initDOMEventListeners();
    const chat = recordChat(element);
    const linesAfter = (act) => {
        const before = chat.lines.length;
        act();
        return chat.text().slice(before);
    };
    const change = (id) => () => sidebar.listeners.change.forEach((listener) => listener({ target: element(id) }));

    element("disconnected").hidden = false;
    assert.deepEqual(linesAfter(change("voiceName")), []); // No session: Connect will use it.
    element("disconnected").hidden = true;
    // They act at once or at the next mic or camera start, or say themselves when they apply.
    for (const id of ["enableAvatarMode", "audioInterval", "videoInterval", "handle", "fcFileInput"]) {
        assert.deepEqual(linesAfter(change(id)), [], id);
    }
    const [line, ...more] = linesAfter(change("saveAvatarVideo"));
    assert.match(line, /applies from the next connection/);
    assert.deepEqual(more, []);
    assert.deepEqual(linesAfter(change("resumption")), []); // Once is enough.
    assert.deepEqual(linesAfter(context.removeFunctionDeclarations), []);

    context.AppState.settingNoteShown = false; // As at Connect.
    assert.deepEqual(linesAfter(context.removeFunctionDeclarations), [line]);
});

test("system instructions changed during a session go to the model, or else apply from the next connection", () => {
    const { context, element, document } = loadSession();
    const sidebar = fakeElement("");
    document.querySelector = (selector) => (selector === ".right-sidebar" ? sidebar : null);
    context.initDOMEventListeners();
    const chat = recordChat(element);
    element("disconnected").hidden = true;
    const target = element("systemInstructions");
    const api = context.AppState.geminiLiveApi;
    for (const [taken, line] of [
        [true, /Sent the new system instructions/],
        [false, /applies from the next connection/],
    ]) {
        api.isSetupComplete = taken;
        target.value = `Taken: ${taken}`;
        sidebar.listeners.change.forEach((listener) => listener({ target }));
        assert.match(chat.text().at(-1), line);
    }
    assert.deepEqual(api.sent, [["instructions", "Taken: true"]]);
});

test("the settings can't be reset from Connect until the session ends", () => {
    const { context, element } = loadSession();
    Object.assign(context.AppState.liveVideoOutputManager, { getRecordings: () => [], clearRecordedChunks() {} });
    for (const [status, disabled] of [
        ["connecting", true],
        ["connected", true],
        ["speaking", true],
        ["disconnected", false],
    ]) {
        context.setAppStatus(status);
        assert.equal(element("resetSettingsBtn").softDisabled, disabled, status);
    }
});

test("a malformed old settings cookie is skipped and deleted; restore goes on", async () => {
    const storage = fakeStorage();
    const app = loadApp({ localStorage: storage });
    const writes = [];
    Object.defineProperty(app.document, "cookie", {
        get: () => "CookieJar_systemInstructions=%E0%A4%A; CookieJar_location=us-east5",
        set: (value) => {
            writes.push(value);
        },
    });
    app.element("location").value = "us-central1";
    app.element("systemInstructions").value = "Page default";
    await app.context.restoreSettings();

    assert.deepEqual(
        writes.map((cookie) => cookie.split("=")[0]),
        ["CookieJar_systemInstructions", "CookieJar_location"]
    );
    assert.ok(writes.every((cookie) => cookie.includes("expires=Thu, 01 Jan 1970")));
    assert.equal(app.element("systemInstructions").value, "Page default");
    assert.equal(app.element("location").value, "us-east5");
    // Change listeners are attached, so later edits are saved.
    app.element("systemInstructions").value = "Edited";
    for (const listener of app.element("systemInstructions").listeners.input) listener();
    assert.equal(JSON.parse(storage.getItem(SETTINGS_KEY)).systemInstructions, "Edited");
});

test("settings that can't be read start from the page defaults", () => {
    const blocked = {
        getItem() {
            throw new Error("Access is denied for this document.");
        },
    };
    for (const storage of [blocked, fakeStorage(), fakeStorage(new Map([[SETTINGS_KEY, "{"]]))]) {
        const { context } = loadApp({ localStorage: storage });
        assert.deepEqual(JSON.parse(JSON.stringify(context.loadSavedSettings())), {});
    }
});

test("saved settings win over the cookies earlier versions used", () => {
    const saved = JSON.stringify({ location: "us-west1", enableAvatarMode: false });
    const { context, document } = loadApp({ localStorage: fakeStorage(new Map([[SETTINGS_KEY, saved]])) });
    document.cookie = "CookieJar_location=europe-west1; CookieJar_systemInstructions=From%20cookie";
    assert.deepEqual(JSON.parse(JSON.stringify(context.loadSavedSettings())), {
        location: "us-west1",
        enableAvatarMode: false,
        systemInstructions: "From cookie",
    });
});

test("a typed interval is replaced by the one the app will use", () => {
    const { context, element, document } = loadApp();
    document.querySelector = (selector) => (selector.startsWith("#") ? element(selector.slice(1)) : null);
    context.initDOMEventListeners();
    const change = (id, typed) => {
        const field = element(id);
        field.value = typed;
        for (const listener of field.listeners.change) listener({ target: field });
        return field.value;
    };
    assert.equal(change("audioInterval", "5000"), "1000");
    assert.equal(change("audioInterval", "1e2"), "100");
    assert.equal(change("audioInterval", ""), "40");
    assert.equal(change("videoInterval", "-5"), "1000");
    assert.equal(change("videoInterval", "7"), "100");
});
