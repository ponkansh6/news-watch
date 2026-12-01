import type { NextConfig } from "next";
import { withWorkflow } from "workflow/next";

const nextConfig: NextConfig = {
  poweredByHeader: false,
  serverExternalPackages: ["@libsql/client"],
  experimental: {
    optimizePackageImports: ["@google/genai", "lucide-react"],
    // The build environment's child-process stdout pipe drops the tsc CLI output.
    useTypeScriptCli: false,
  },
};

export default withWorkflow(nextConfig);
