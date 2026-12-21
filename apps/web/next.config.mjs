/** @type {import('next').NextConfig} */
const isDesktopExport = process.env.OSMIUM_DESKTOP_EXPORT === '1';

const nextConfig = {
  reactStrictMode: true,
  output: isDesktopExport ? 'export' : undefined,
  images: { unoptimized: true },
  transpilePackages: ['@nexora/types', '@nexora/shared', '@nexora/utilities'],
};

export default nextConfig;
