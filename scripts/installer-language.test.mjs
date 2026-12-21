import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const configPath = path.join(repoRoot, "src-tauri", "tauri.conf.json");
const templatePath = path.join(repoRoot, "src-tauri", "installer", "sovrel-installer.nsi");
const hooksPath = path.join(repoRoot, "src-tauri", "installer", "sovrel-nsis-hooks.nsh");

function readInstallerSources() {
  return {
    config: JSON.parse(fs.readFileSync(configPath, "utf8")),
    template: fs.readFileSync(templatePath, "utf8"),
    hooks: fs.readFileSync(hooksPath, "utf8"),
  };
}

function uncommentedLines(source) {
  return source
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line && !line.startsWith(";"));
}

test("NSIS config ships only complete supported languages and follows Windows UI language", () => {
  const { config } = readInstallerSources();
  const nsis = config.bundle?.windows?.nsis;

  assert.deepEqual(nsis?.languages, ["English", "SimpChinese"]);
  assert.equal(nsis?.displayLanguageSelector, false);
  assert.equal(nsis?.template, "installer/sovrel-installer.nsi");
  assert.equal(nsis?.installerHooks, "installer/sovrel-nsis-hooks.nsh");
});

test("NSIS template keeps installer and uninstaller language selection consistent", () => {
  const { template } = readInstallerSources();

  assert.match(
    template,
    /{{#each languages}}\s*!insertmacro MUI_LANGUAGE "{{this}}"/,
  );
  assert.match(
    template,
    /!if "\$\{DISPLAYLANGUAGESELECTOR\}" == "true"\s*!insertmacro MUI_LANGDLL_DISPLAY\s*!insertmacro MUI_LANGDLL_SAVELANGUAGE\s*!endif/,
  );
  assert.match(
    template,
    /Function un\.onInit[\s\S]*?!if "\$\{DISPLAYLANGUAGESELECTOR\}" == "true"\s*!insertmacro MUI_UNGETLANGUAGE\s*!endif/,
  );
  assert.equal(template.match(/!insertmacro MUI_UNGETLANGUAGE/g)?.length, 1);

  const languagesIndex = template.indexOf("!insertmacro MUI_LANGUAGE");
  const languageFilesIndex = template.indexOf("{{#each language_files}}");
  const hooksIncludeIndex = template.indexOf('!include "{{installer_hooks}}"');
  assert.ok(languagesIndex >= 0, "MUI languages must be declared");
  assert.ok(languageFilesIndex > languagesIndex, "Tauri language files must follow MUI languages");
  assert.ok(
    hooksIncludeIndex > languageFilesIndex,
    "hooks must load after LANG_* defines are available",
  );

  for (const command of ["DetailPrint", "MessageBox", "Abort", "FileWrite"]) {
    for (const line of uncommentedLines(template).filter((entry) => entry.startsWith(`${command} `))) {
      const quoted = [...line.matchAll(/"([^"]*)"/g)].map((match) => match[1]);
      if (quoted.length === 0) continue;
      assert.match(
        quoted[0],
        /^\$\([A-Za-z0-9_]+\)$/,
        `${command} message must use a localized LangString: ${line}`,
      );
    }
  }

  const headerTexts = [...template.matchAll(/!insertmacro MUI_HEADER_TEXT "([^"]+)" "([^"]+)"/g)];
  assert.ok(headerTexts.length > 0, "reinstall page must declare localized header text");
  for (const [, title, subtitle] of headerTexts) {
    assert.match(title, /^\$\([A-Za-z0-9_]+\)$/);
    assert.match(subtitle, /^(?:\$\([A-Za-z0-9_]+\)|\$R5)$/);
  }
});

test("NSIS hooks localize every Details message for each configured language", () => {
  const { config, hooks } = readInstallerSources();
  const configuredLanguages = config.bundle.windows.nsis.languages;
  const expectedLangMacros = configuredLanguages.map((language) => language.toUpperCase());

  const translations = new Map();
  for (const match of hooks.matchAll(
    /^LangString\s+(SovrelHook\w+)\s+\$\{LANG_(\w+)\}\s+"([^"]*)"\s*$/gm,
  )) {
    const [, name, langMacro, value] = match;
    if (!translations.has(name)) translations.set(name, new Map());
    translations.get(name).set(langMacro, value);
  }

  const references = new Set(
    [...hooks.matchAll(/\$\((SovrelHook\w+)\)/g)].map((match) => match[1]),
  );
  assert.ok(references.size > 0, "hooks must expose localized Details messages");
  assert.deepEqual([...translations.keys()].sort(), [...references].sort());

  for (const name of references) {
    assert.ok(translations.has(name), `missing LangString declarations for ${name}`);
    const values = translations.get(name);
    assert.deepEqual([...values.keys()].sort(), [...expectedLangMacros].sort());
    for (const language of configuredLanguages) {
      const value = values.get(language.toUpperCase());
      assert.ok(value && value.trim().length > 0, `${name} is empty for ${language}`);
      if (language === "English") {
        assert.doesNotMatch(value, /[\u3400-\u9fff]/, `${name} English text contains CJK`);
      }
      if (language === "SimpChinese") {
        assert.match(value, /[\u3400-\u9fff]/, `${name} Chinese text is not translated`);
      }
    }
  }

  const detailPrints = uncommentedLines(hooks).filter((line) => line.startsWith("DetailPrint "));
  const detailReferences = [];
  for (const line of detailPrints) {
    const match = line.match(/^DetailPrint "\$\((SovrelHook\w+)\)"$/);
    assert.ok(match, `DetailPrint must use a localized LangString: ${line}`);
    detailReferences.push(match[1]);
  }
  assert.deepEqual([...new Set(detailReferences)].sort(), [...references].sort());

  const taskkillLines = uncommentedLines(hooks).filter((line) => line.startsWith("nsExec::Exec"));
  assert.equal(taskkillLines.length, 4);
  for (const line of taskkillLines) {
    assert.match(line, /^nsExec::Exec 'taskkill \/IM "[^"]+" \/T(?: \/F)?'$/);
  }
  assert.doesNotMatch(hooks, /nsExec::ExecToLog/, "taskkill output must not inject OS text");
});
