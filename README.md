# OKbox 插件

## 一、在线导入地址（GitHub）

上传到 GitHub 后，在 OKbox「插件」页的导入框里填 **raw 地址**（不是网页地址）：

```
https://raw.githubusercontent.com/<你的用户名>/<你的仓库名>/main/plugin-cat-host.json
```

国内访问 raw 慢的话用镜像：

```
https://cdn.jsdelivr.net/gh/<你的用户名>/<你的仓库名>@main/plugin-cat-host.json
```

> 必须是直出 JSON 内容的地址。填 `github.com/.../blob/...` 会报「不是合法的 JSON 文件」。

## 二、文件

```
plugin-cat-host.json   # 在线导入用的插件包（唯一需要的东西）
src/cat-host.js        # 插件逻辑源码（可读版）
README.md              # 本文件
```
