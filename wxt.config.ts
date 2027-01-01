import tailwindcss from '@tailwindcss/vite'
import { mkdirSync, readFileSync } from 'node:fs'
import { defineConfig } from 'wxt'

const chromeProfile = '.wxt/chrome-data'
mkdirSync(chromeProfile, { recursive: true })

const pkg = JSON.parse(readFileSync('./package.json', 'utf-8'))

export default defineConfig({
  srcDir: 'src',
  modules: ['@wxt-dev/module-react'],
  webExt: {
    chromiumProfile: chromeProfile,
    keepProfileChanges: true,
    chromiumArgs: ['--hide-crash-restore-bubble'],
  },
  vite: () => ({
    plugins: [
      tailwindcss(),
      {
        // The bundler labels each module with its path, absolute for the
        // background entry, and unminified output keeps the label: without this
        // every release carries the home folder of whoever built it.
        name: 'no-local-paths',
        generateBundle(_, bundle) {
          for (const file of Object.values(bundle)) {
            if (file.type === 'chunk') file.code = file.code.replaceAll(`${process.cwd()}/`, '')
          }
        },
      },
    ],
    define: {
      __VERSION__: JSON.stringify(pkg.version),
      __BUILD_TIME__: JSON.stringify(new Date().toISOString()),
    },
    build: {
      // Deliberate. This is loaded unpacked, never from the Web Store, so
      // bundle size buys nothing — and readable output means anyone can audit
      // what the extension does with their conversations before running it.
      minify: false,
    },
  }),
  manifest: {
    name: 'Date Bro',
    description: 'AI dating coach — build a picture of your date, and know what to say next',
    // `cookies` + `declarativeNetRequest` serve the zero-key session backends
    // (Qwen on chat.qwen.ai and Google AI Studio on alkalimakersuite-pa).
    // `tabs` + `scripting` serve Qwen's token/device read, AI Studio's BotGuard
    // mint tab, and the five importers in `lib/import/`. `storage` holds
    // settings; everything else lives in IndexedDB inside the app page.
    permissions: ['storage', 'tabs', 'scripting', 'cookies', 'declarativeNetRequest'],
    host_permissions: ['*://*/*'],
    icons: {
      16: 'assets/icon-16.png',
      32: 'assets/icon-32.png',
      48: 'assets/icon-48.png',
      128: 'assets/icon-128.png',
    },
    action: {
      default_title: 'Open Date Bro',
    },
  },
})
