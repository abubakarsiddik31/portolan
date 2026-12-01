import { describe, expect, it } from "vitest";

import { controlLabel, type DomTree, iconName, isIconLabel } from "./icons.js";

type Spec = {
  tag: string;
  attrs?: Record<string, string>;
  text?: string;
  children?: Spec[];
};

/** Build a DomTree from a nested spec; the root is index 0. */
function tree(spec: Spec): DomTree {
  const out: DomTree = { nodeName: [], value: [], attributes: [], children: [] };
  const add = (node: Spec): number => {
    const index = out.nodeName.length;
    out.nodeName.push(node.tag);
    out.value.push(undefined);
    out.attributes.push(node.attrs);
    out.children.push([]);
    if (node.text !== undefined) {
      const text = out.nodeName.length;
      out.nodeName.push("#text");
      out.value.push(node.text);
      out.attributes.push(undefined);
      out.children.push([]);
      out.children[index]?.push(text);
    }
    for (const child of node.children ?? []) out.children[index]?.push(add(child));
    return index;
  };
  add(spec);
  return out;
}

const button = (...children: Spec[]): DomTree => tree({ tag: "BUTTON", children });

describe("iconName", () => {
  it("reads an icon-set class and drops the variant number", () => {
    const dom = button({
      tag: "svg",
      attrs: { class: "lucide lucide-trash-2", "aria-hidden": "true" },
    });
    expect(iconName(dom, 0)).toBe("trash");
  });

  it("skips Font Awesome style and size tokens", () => {
    const dom = button({ tag: "I", attrs: { class: "fa fa-solid fa-fw fa-lg fa-2x fa-pencil" } });
    expect(iconName(dom, 0)).toBe("pencil");
  });

  it("keeps real icons that share a word with a modifier", () => {
    const cls = (c: string) => iconName(button({ tag: "svg", attrs: { class: c } }), 0);
    expect(cls("lucide lucide-rotate-ccw")).toBe("rotate ccw");
    expect(cls("lucide lucide-flip-horizontal")).toBe("flip horizontal");
    expect(cls("tabler-icon tabler-icon-stack")).toBe("stack");
    expect(cls("bi bi-border-all")).toBe("border all");
    expect(cls("fa-solid fa-rotate-90 fa-rotate-right")).toBe("rotate right");
    expect(cls("fa fa-border fa-pull-left fa-spin fa-gear")).toBe("gear");
    expect(cls("icon icon-lg")).toBeUndefined();
  });

  it("reads a Material UI icon's test id from a dev build", () => {
    const named = (id: string) =>
      iconName(button({ tag: "svg", attrs: { class: "MuiSvgIcon-root", "data-testid": id } }), 0);
    expect(named("DeleteIcon")).toBe("delete");
    expect(named("DarkModeOutlinedIcon")).toBe("dark mode");
    expect(named("row-delete")).toBeUndefined();
  });

  it("reads a sprite reference", () => {
    const dom = button({
      tag: "svg",
      children: [{ tag: "use", attrs: { href: "/sprite.svg#icon-settings" } }],
    });
    expect(iconName(dom, 0)).toBe("settings");
  });

  it("reads a Material ligature", () => {
    const dom = button({
      tag: "SPAN",
      attrs: { class: "material-icons-outlined" },
      text: "delete",
    });
    expect(iconName(dom, 0)).toBe("delete");
  });

  it("prefers an svg title over a class", () => {
    const dom = button({
      tag: "svg",
      attrs: { class: "lucide-x" },
      children: [{ tag: "title", text: "Close dialog" }],
    });
    expect(iconName(dom, 0)).toBe("close dialog");
  });

  it("reads a label on an aria-hidden child, but not on the control itself", () => {
    expect(iconName(button({ tag: "SPAN", attrs: { "aria-label": "Edit row" } }), 0)).toBe(
      "edit row",
    );
    expect(
      iconName(tree({ tag: "BUTTON", attrs: { "aria-label": "ignored" } }), 0),
    ).toBeUndefined();
  });

  it("reads data-icon on the control itself", () => {
    expect(iconName(tree({ tag: "BUTTON", attrs: { "data-icon": "more-vertical" } }), 0)).toBe(
      "more vertical",
    );
  });

  it("strips build hashes from an image file name", () => {
    const dom = button({ tag: "IMG", attrs: { src: "/static/kebab.3f2a9c1b.svg?v=2", alt: "" } });
    expect(iconName(dom, 0)).toBe("kebab");
  });

  it("does not name a control from a data URL or a hash alone", () => {
    expect(
      iconName(button({ tag: "IMG", attrs: { src: "data:image/png;base64,AAAA" } }), 0),
    ).toBeUndefined();
    expect(
      iconName(button({ tag: "IMG", attrs: { src: "/a/9f8e7d6c5b.png" } }), 0),
    ).toBeUndefined();
  });

  it("returns undefined when nothing says what the icon is", () => {
    expect(iconName(button({ tag: "svg", children: [{ tag: "path" }] }), 0)).toBeUndefined();
  });

  it("never uses an id or a test id", () => {
    const dom = tree({ tag: "BUTTON", attrs: { id: "delete-btn", "data-testid": "row-delete" } });
    expect(iconName(dom, 0)).toBeUndefined();
  });
});

describe("controlLabel", () => {
  it("prefers the accessible name, then the icon", () => {
    expect(controlLabel({ name: "Save", icon: "disk" })).toBe("Save");
    expect(controlLabel({ name: "", icon: "trash" })).toBe("[icon: trash]");
    expect(controlLabel({ name: "" })).toBe("");
    expect(isIconLabel("[icon: trash]")).toBe(true);
    expect(isIconLabel("Trash")).toBe(false);
  });
});
