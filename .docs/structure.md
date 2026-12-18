# `repos`

- `top`
    - 按 `starCount` 排序
- `contributed`
    - 来源 `Pull Requests` 且状态为 `Merged`
    - 使用 `latestRef` 标注最新合并 `Pull Request` 编号, 例如 `{ "latestRef": "#120" }`
- `maintained`
    - 来源提交记录，且为仓库贡献榜第一
    - 仓库指标使用 `publicCount`、`privateCount`、`forkCount` 和 `starCount`
    - `role`
        - `owner`: 唯一贡献者
        - `lead`: 有其他贡献者