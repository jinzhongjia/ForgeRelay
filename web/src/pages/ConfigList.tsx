import { createResource, createSignal, For, Match, Show, Switch } from "solid-js";
import { A, useNavigate } from "@solidjs/router";
import { Download, Plus, Upload } from "lucide-solid";
import { api, configExportUrl } from "../api/client";
import { ApiError } from "../api/client";
import {
  Button,
  Card,
  ErrorState,
  Field,
  Input,
  PageHeader,
  RelativeTime,
  Table,
  Textarea,
  useToast,
} from "../ui";
import { buttonClass } from "../ui/Button";
import { errorMessage, seg, usePageTitle } from "./format";

/** Extract the repo from a YAML document's top-level `repo:` line (import helper). */
export function repoFromYaml(yaml: string): string | null {
  const match = yaml.match(/^\s*repo:\s*(\S+)\s*$/m);
  return match !== null ? match[1]! : null;
}

export function ConfigListPage() {
  usePageTitle("配置");
  const toast = useToast();
  const navigate = useNavigate();
  const [configsRes, { refetch }] = createResource(() => api.configs());

  const [importText, setImportText] = createSignal("");
  const [importNote, setImportNote] = createSignal("");
  const [importFile, setImportFile] = createSignal<File | null>(null);
  const [importing, setImporting] = createSignal(false);
  const [importError, setImportError] = createSignal<string | null>(null);

  const doImport = async () => {
    setImportError(null);
    let yaml = importText();
    const file = importFile();
    if (file !== null) {
      try {
        yaml = await file.text();
      } catch {
        setImportError("读取导入文件失败");
        return;
      }
    }
    if (yaml.trim() === "") {
      setImportError("导入内容为空：请粘贴 YAML 或选择文件");
      return;
    }
    setImporting(true);
    try {
      const repo = repoFromYaml(yaml);
      const projects = configsRes()?.projects ?? [];
      const existing = repo !== null ? projects.find((project) => project.repo === repo) : undefined;
      const saved = await api.saveConfig({
        yaml,
        baseVersion: existing !== undefined ? existing.activeVersion : null,
        note: importNote().trim() !== "" ? importNote() : null,
        ...(existing !== undefined ? { projectId: existing.id } : {}),
      });
      toast.success(`导入已保存为版本 ${saved.version}`);
      void refetch();
      navigate(`/config/${seg(saved.projectId)}`);
    } catch (error) {
      if (error instanceof ApiError && error.status === 409) {
        setImportError("导入被拒：版本冲突，请打开对应配置项目先对比当前生效版本");
      } else if (error instanceof ApiError && error.details !== null && typeof error.details === "object" && "errors" in error.details) {
        const errors = (error.details as { errors?: Array<{ path: readonly (string | number)[]; message: string }> }).errors;
        const first = errors?.[0];
        setImportError(
          first !== undefined
            ? `导入校验失败（${first.path.join(".")}: ${first.message}）`
            : "导入校验失败",
        );
      } else {
        setImportError(errorMessage(error, "导入失败"));
      }
    } finally {
      setImporting(false);
    }
  };

  return (
    <>
      <PageHeader
        title="配置"
        description="每个仓库一份 YAML 配置，原文即生效配置（没有表单视图）。保存会生成新版本，历史版本可回滚生效。"
        actions={
          <A href="/config/new" class={buttonClass({ variant: "primary" })}>
            <Plus size={16} />
            新建配置
          </A>
        }
      />
      <Switch>
        <Match when={configsRes.loading}>
          <Table
            loading
            caption="配置项目"
            columns={[{ label: "仓库" }, { label: "生效版本" }, { label: "更新时间" }, { label: "操作" }]}
          />
        </Match>
        <Match when={configsRes.error !== undefined}>
          <ErrorState
            message={errorMessage(configsRes.error, "配置列表加载失败")}
            onRetry={() => void refetch()}
          />
        </Match>
        <Match when={configsRes() !== undefined}>
          <Show when={configsRes()}>
            {(data) => (
              <Table
                caption="配置项目"
                empty={data().projects.length === 0}
                emptyTitle="暂无配置项目"
                emptyDescription="点击「新建配置」从模板开始，或在下方导入一份 YAML 作为新项目。"
                columns={[
                  { label: "仓库" },
                  { label: "生效版本" },
                  { label: "更新时间" },
                  { label: "操作" },
                ]}
              >
                <For each={data().projects}>
                  {(project) => (
                    <tr>
                      <td>
                        <A href={`/config/${seg(project.id)}`}>{project.repo}</A>
                      </td>
                      <td>{project.activeVersion === null ? "（无）" : `v${project.activeVersion}`}</td>
                      <td>
                        <RelativeTime time={project.updatedAt} />
                      </td>
                      <td>
                        <span class="cell-actions">
                          <A href={`/config/${seg(project.id)}`}>编辑</A>
                          <a href={configExportUrl(project.id)} class="inline-flex">
                            <Download size={14} />
                            导出 YAML
                          </a>
                        </span>
                      </td>
                    </tr>
                  )}
                </For>
              </Table>
            )}
          </Show>
        </Match>
      </Switch>

      <Card title="导入为新项目">
        <p class="muted">
          粘贴或上传 YAML 导入；仓库已存在时将基于其当前生效版本保存为新版本。导入与保存走同一条编译校验路径，校验通过才保存。
        </p>
        <Show when={importError() !== null}>
          <p class="banner banner-error" role="alert">
            {importError()}
          </p>
        </Show>
        <Field label="粘贴 YAML" id="list-import-yaml">
          <Textarea
            id="list-import-yaml"
            rows={8}
            class="mono-area"
            value={importText()}
            placeholder="repo: owner/repo …"
            onInput={(event) => setImportText(event.currentTarget.value)}
          />
        </Field>
        <Field label="或上传文件" id="list-import-file">
          <input
            id="list-import-file"
            type="file"
            accept=".yml,.yaml,text/yaml,text/plain"
            onChange={(event) => {
              const files = event.currentTarget.files;
              setImportFile(files !== null && files.length > 0 ? files[0]! : null);
            }}
          />
        </Field>
        <Field label="备注（可选）" id="list-import-note">
          <Input
            id="list-import-note"
            value={importNote()}
            placeholder="本次导入说明"
            onInput={(event) => setImportNote(event.currentTarget.value)}
          />
        </Field>
        <Button loading={importing()} disabled={importing()} onClick={() => void doImport()}>
          <Upload size={16} />
          导入并保存为新版本
        </Button>
      </Card>
    </>
  );
}
