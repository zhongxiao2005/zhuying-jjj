import { defineConfig } from 'vite'
import vue from '@vitejs/plugin-vue'
import { localApiPlugin } from './localApi.js'

export default defineConfig({
  plugins: [vue(), localApiPlugin()],
  build: { rolldownOptions: { output: { codeSplitting: {
    groups: [{ name: 'maplibre', test: /node_modules[\\/]maplibre-gl[\\/]/ }],
  } } } },
})
