import js from "@eslint/js";
import prettier from "eslint-plugin-prettier";
import globals from "globals";
import { defineConfig, globalIgnores } from "eslint/config";

export default defineConfig([
  globalIgnores(["node_modules/**", "dist/**"]),
  {
    files: ["**/*.{js,mjs,cjs}"],
    plugins: { prettier },
    rules: { "prettier/prettier": "error" },
  },

  {
    files: ["**/*.js"],
    ignores: ["scripts/**", "tests/**"],

    languageOptions: {
      ecmaVersion: "latest",
      sourceType: "script",

      globals: {
        ...globals.browser,
        ...globals.webextensions,
      },
    },

    rules: {
      ...js.configs.recommended.rules,
      "no-eval": "error",
      "no-new-func": "error",
      "no-restricted-syntax": [
        "error",
        {
          selector: "FunctionDeclaration[id.name=/^.{1,2}$/]",
          message:
            "Use descriptive function names of at least three characters.",
        },
      ],
      "no-empty": [
        "error",
        {
          allowEmptyCatch: true,
        },
      ],

      "no-unused-vars": [
        "error",
        {
          argsIgnorePattern: "^_",
          caughtErrors: "none",
        },
      ],
    },
  },

  {
    files: ["scripts/**/*.js", "tests/**/*.js", "**/*.mjs", "**/*.cjs"],

    languageOptions: {
      ecmaVersion: "latest",

      globals: {
        ...globals.node,
      },
    },

    rules: {
      ...js.configs.recommended.rules,
      "no-empty": [
        "error",
        {
          allowEmptyCatch: true,
        },
      ],

      "no-unused-vars": [
        "error",
        {
          argsIgnorePattern: "^_",
          caughtErrors: "none",
        },
      ],
    },
  },
  {
    files: ["tests/firefox.test.mjs", "tests/marketplace.mjs"],
    languageOptions: { globals: globals.browser },
  },
]);
