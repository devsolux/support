// TypeScript 6 checks side-effect imports; Vite bundles stylesheets imported from source.
declare module '*.css';
declare module '*.png' {
  const url: string;
  export default url;
}
