import type { NextConfig } from "next";
import path from "path";
import { fileURLToPath } from "url";

const nextConfig: NextConfig = {
  // HEIC decoding runs libheif compiled to WebAssembly; load it with Node's require, unbundled.
  serverExternalPackages: ["heic-decode", "libheif-js"],
  turbopack: {
    root: path.dirname(fileURLToPath(import.meta.url)),
  },
};

export default nextConfig;
