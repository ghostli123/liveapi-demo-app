// script.js: Saved settings, environment and model choices, and the settings controls.
const test = require("node:test");
const assert = require("node:assert/strict");
const { fakeElement, fakeStorage, loadApp, loadSession } = require("./script-helpers");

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
async function loadWithSettings(storage) {
    const app = loadApp({ localStorage: storage });
    const select = (id, value, values) =>
        Object.assign(app.element(id), { value, options: values.map((v) => ({ value: v })) });
    select("transportMode", "webrtc", ["webrtc", "websocket"]);
    select("envApiHost", "autopush", ["autopush", "prod", "prod-us-rep"]);
    app.element("liveApiModel").value = "gemini-3.1-flash-live-preview-04-2026";
    await app.context.restoreSettings();
    return app;
}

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

test("handleModelChange syncs transportMode to websocket when switching prod-us-rep to prod", async () => {
    const storage = fakeStorage(
        new Map([[SETTINGS_KEY, JSON.stringify({ envApiHost: "prod-us-rep", transportMode: "webrtc" })]])
    );
    const { context, element } = await loadWithSettings(storage);
    element("location").value = "europe-west4";
    element("liveApiModel").value = "gemini-3.5-live-early-exp";
    context.handleModelChange();

    assert.equal(element("location").value, "us-central1");
    assert.equal(element("envApiHost").value, "prod");
    assert.equal(element("transportMode").value, "websocket");
    const saved = JSON.parse(storage.getItem(SETTINGS_KEY));
    assert.equal(saved.envApiHost, "prod");
    assert.equal(saved.transportMode, "websocket");
    assert.equal(saved.preferredTransport, "webrtc");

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
    fresh.context.handleModelChange();
    assert.equal(fresh.element("envApiHost").value, "prod");
    assert.equal(fresh.element("transportMode").value, "websocket");
    assert.equal(fresh.context.AppState.preferredTransport, "webrtc");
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

test("loadSavedSettings ignores non-object localStorage JSON and preserves cookie migration", async () => {
    for (const raw of ["123", '"abc"', "true", "[1,2]", "null", "false", "0", '""']) {
        const storage = fakeStorage(new Map([[SETTINGS_KEY, raw]]));
        const app = loadApp({ localStorage: storage });
        const saved = app.context.loadSavedSettings();
        assert.equal(typeof saved, "object", `raw=${raw} should yield an object`);
        assert.notEqual(saved, null, `raw=${raw} should not yield null`);
        assert.equal(Array.isArray(saved), false, `raw=${raw} should not yield an array`);
        assert.deepEqual(JSON.parse(JSON.stringify(saved)), {});

        const writes = [];
        Object.defineProperty(app.document, "cookie", {
            get: () => "CookieJar_location=europe-west1; CookieJar_systemInstructions=Be%20brief",
            set: (value) => {
                writes.push(value);
            },
        });
        Object.assign(app.element("location"), {
            value: "us-central1",
            options: [{ value: "us-central1" }, { value: "europe-west1" }],
        });
        app.element("systemInstructions").value = "Page default";

        await app.context.restoreSettings();
        assert.equal(app.element("location").value, "europe-west1", `raw=${raw} dropped CookieJar_location`);
        assert.equal(
            app.element("systemInstructions").value,
            "Be brief",
            `raw=${raw} dropped CookieJar_systemInstructions`
        );
        assert.deepEqual(
            writes.map((cookie) => cookie.split("=")[0]),
            ["CookieJar_systemInstructions", "CookieJar_location"]
        );
        const persisted = JSON.parse(storage.getItem(SETTINGS_KEY));
        assert.equal(persisted.location, "europe-west1");
        assert.equal(persisted.systemInstructions, "Be brief");
    }

    // A valid saved object still takes precedence over legacy cookies.
    const validStorage = fakeStorage(
        new Map([[SETTINGS_KEY, JSON.stringify({ location: "us-west1", enableAvatarMode: false })]])
    );
    const validApp = loadApp({ localStorage: validStorage });
    validApp.document.cookie = "CookieJar_location=europe-west1; CookieJar_systemInstructions=From%20cookie";
    const merged = validApp.context.loadSavedSettings();
    assert.deepEqual(JSON.parse(JSON.stringify(merged)), {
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
    assert.equal(change("audioInterval", ""), "200");
    assert.equal(change("videoInterval", "-5"), "400");
    assert.equal(change("videoInterval", "7"), "100");
});
