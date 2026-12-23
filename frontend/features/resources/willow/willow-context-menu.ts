import type { IFileMenuOption, IParsedEntity, TContextMenuType } from "@svar-ui/react-filemanager";
import type { ResourceEntry } from "./willow-entries";
import { entryOf } from "./willow-selection";

/**
 * 右键菜单只保留真实接口支持、且其它入口没有承载的动作。
 *
 * - 「add」是 SVAR 给侧栏「新建」按钮用的菜单模式。本页把创建统一收敛到工具栏的
 *   「新建」下拉和空白区右键菜单，这里返回空数组（必须是数组，lib 会对它调用
 *   `.map`），不重复露出创建入口。
 * - 「body」（在文件列表空白处右键）除了粘贴，还提供新建文件夹与新建文件：这是用户
 *   在空白区最直接的下一个动作，点击后走本页的新建对话框（`handler`），不使用 SVAR
 *   自带的命名弹窗。空白区没有选中项，所以复制/剪切/重命名/下载/删除都不会出现。
 * - 其余动作（复制/剪切/粘贴/重命名/下载/删除）仍然可用，快捷键沿用正式资源页口径：
 *   Ctrl+C、Ctrl+X、Ctrl+V、F2、Delete；下载不占快捷键。
 * - SVAR 会在窄容器下自动往菜单里塞一个「预览」项（切换它自带的预览面板），
 *   而本页的显式预览入口只有详情区主操作，那一项由 willow-menu.css 隐藏。
 *
 * 图标只用 `wxi-*`：官方 `wx-icons.css` 是唯一引入的图标字体，默认菜单里的
 * `mdi mdi-*` 会因为没加载 Material Design Icons 而显示成空块。
 */
export const menuOptions = (mode: TContextMenuType): IFileMenuOption[] => {
  if (mode === "add") return [];
  if (mode === "body") {
    return [
      { icon: "wxi-folder", text: "新建文件夹", id: "new-folder" },
      { icon: "wxi-file", text: "新建文件", id: "new-file" },
      { comp: "separator" },
      { icon: "wxi-content-paste", text: "粘贴", hotkey: "Ctrl+V", id: "paste" },
    ];
  }
  if (mode === "multiselect") {
    return [
      { icon: "wxi-content-copy", text: "复制", hotkey: "Ctrl+C", id: "copy" },
      { icon: "wxi-content-cut", text: "剪切", hotkey: "Ctrl+X", id: "move" },
      { comp: "separator" },
      { icon: "wxi-download", text: "下载", id: "download" },
      { comp: "separator" },
      { icon: "wxi-close", text: "删除", hotkey: "Delete", id: "delete" },
    ];
  }
  return [
    ...(mode === "folder" ? [] : [{ icon: "wxi-download", text: "下载", id: "download" }]),
    { icon: "wxi-edit", text: "重命名", hotkey: "F2", id: "rename" },
    { icon: "wxi-content-copy", text: "复制", hotkey: "Ctrl+C", id: "copy" },
    { icon: "wxi-content-cut", text: "剪切", hotkey: "Ctrl+X", id: "move" },
    { icon: "wxi-content-paste", text: "粘贴", hotkey: "Ctrl+V", id: "paste" },
    { comp: "separator" },
    { icon: "wxi-close", text: "删除", hotkey: "Delete", id: "delete" },
  ];
};

/** 菜单项 handler 收到的上下文：快捷键分发给实体，菜单点击给的是 id。 */
type MenuActionContext = { context?: IParsedEntity | string | number | null };

/**
 * 给菜单项补上实际执行函数。
 *
 * SVAR 的 `hotkeys()` 只对内置按键（Ctrl+C / Ctrl+X / Ctrl+V / Delete，以及它自己
 * 写死的 Ctrl+R / Ctrl+D）走内部 switch，其余自定义快捷键一律转交菜单项的
 * `handler`。F2 重命名要沿用正式资源页的习惯，就必须在这里显式实现；同一份
 * handler 也让右键菜单的「重命名」点击走本页的对话框，而不是 SVAR 的命名弹窗。
 *
 * Args:
 *   rename: 打开本页重命名对话框；传 null 表示上下文已失效，什么都不做。
 *   resolve: 按 id 取实体，用于菜单点击回调只给 id 的情况。
 *   create: 打开本页新建对话框；kind 明确是文件夹还是文件。
 *
 * Returns:
 *   可直接交给 `<Filemanager menuOptions={...}>` 的函数。
 */
export function createMenuOptions(
  rename: (entry: ResourceEntry | null) => void,
  resolve: (id: string) => IParsedEntity | null,
  create: (kind: "directory" | "file") => void,
) {
  return (mode: TContextMenuType): IFileMenuOption[] => {
    const options = menuOptions(mode);
    // 空白区的两个创建项继续走本页对话框：SVAR 内建的命名弹窗不落真实接口，
    // 也没有失败保留输入，这里用 handler 直接接过去。
    if (mode === "body") {
      return options.map((option) => {
        if (option.id !== "new-folder" && option.id !== "new-file") return option;
        const kind = option.id === "new-folder" ? "directory" : "file";
        return { ...option, handler: () => create(kind) };
      });
    }
    if (mode !== "file" && mode !== "folder") return options;
    return options.map((option) => {
      if (option.id !== "rename") return option;
      return {
        ...option,
        handler: ({ context }: MenuActionContext) => {
          const entity = typeof context === "string" || typeof context === "number"
            ? resolve(String(context))
            : context ?? null;
          rename(entity ? entryOf(entity, entity.type === "folder" ? "directory" : "file") : null);
        },
      };
    });
  };
}

/**
 * 选择器模式的右键菜单：只留下载。
 *
 * 聊天附件选文件只需要「找到并选中它」；新建、上传、重命名、删除、移动/复制
 * 都是资源页的整理动作，在选择器里出现只会让人误以为会改动资源库。下载不改变
 * 任何数据，保留它是为了在选择前能把文件取到本地看。
 *
 * Args:
 *   mode: SVAR 给出的菜单场景（add/body/file/folder/multiselect）。
 *
 * Returns:
 *   仅文件可用的下载项；其余场景返回空数组（lib 会对返回值调用 `.map`）。
 */
export const pickerMenuOptions = (mode: TContextMenuType): IFileMenuOption[] => {
  if (mode === "file") return [{ icon: "wxi-download", text: "下载", id: "download" }];
  return [];
};
