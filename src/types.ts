export type Json =
  string | number | boolean | null | Json[] | { [key: string]: Json };
export type DocumentDefinition = {
  id: string;
  title: string;
  group: string;
  kind: "fields" | "collection" | "page";
  data: Json;
};
export type CmsDocument = DocumentDefinition & {
  draft: Json;
  published: Json | null;
  version: number;
  updatedAt: string;
  publishedAt: string | null;
};
export type CmsSnapshot = Record<string, Json>;
export type MediaItem = {
  id: string;
  name: string;
  alt: string;
  mime: string;
  size: number;
  width: number;
  height: number;
  createdAt: string;
  url: string;
};
export type AdminUser = {
  id: string;
  email: string;
  name: string;
  role: "owner" | "editor";
};
export type ContentBlock = {
  id: string;
  type: "text" | "image" | "split";
  title: string;
  body: string;
  image: string;
  alt: string;
  link: string;
  linkLabel: string;
  enabled: boolean;
};
