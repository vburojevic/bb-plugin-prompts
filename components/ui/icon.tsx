import {
  experimental_Icon,
  type ExperimentalIconProps,
} from "@get-bb/plugin-sdk/app";

// bb's registry `icon`: a thin wrapper over the host's `experimental_Icon`, so
// the plugin draws bb's own glyphs instead of bundling an icon set.
//
// bb 0.50 has no glyph for the names below. The plugin ships them as SVGs,
// declared in package.json `bb.branding.experimental_icons`, and the host
// draws them under the plugin's namespace (`prompts/<name>`).
const PLUGIN_ICONS: Readonly<Record<string, string>> = {
  Activity: "prompts/activity",
  Bookmark: "prompts/bookmark",
  GitCommit: "prompts/git-commit",
  History: "prompts/history",
  Idea: "prompts/idea",
  Image: "prompts/image",
  Rocket: "prompts/rocket",
  Sparkles: "prompts/sparkles",
  Undo: "prompts/undo",
};

export type IconName = string;
export type IconProps = ExperimentalIconProps;

export function Icon({ name, ...props }: IconProps) {
  const Host = experimental_Icon;
  const glyph = Object.hasOwn(PLUGIN_ICONS, name) ? PLUGIN_ICONS[name]! : name;
  return <Host name={glyph} {...props} />;
}
