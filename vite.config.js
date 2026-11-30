import { defineConfig } from 'vite';

// Relative asset URLs make the same build work locally, at a custom domain,
// and at https://<account>.github.io/<repository>/ without server rewrites.
export default defineConfig({
  base: './'
});
