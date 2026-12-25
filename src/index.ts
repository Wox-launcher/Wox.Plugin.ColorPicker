import { actionIcons } from "./actionIcons"
import { Context, ExecuteResultAction, FormActionContext, FormResultAction, Plugin, PluginInitParams, PublicAPI, Query, Result, ResultAction, WoxImage } from "@wox-launcher/wox-plugin"
import type { PluginSettingDefinitionItem } from "@wox-launcher/wox-plugin/types/setting.js"
import { spawn } from "child_process"
import fs from "fs"
import path from "path"

let api: PublicAPI
let pluginDirectory: string

type ColorHex = `#${string}`
type KeywordMap = Record<string, string[]>

const SETTINGS_COLOR_HISTORY = "colorHistory"
const SETTINGS_FAVORITES = "favoriteColors"
const SETTINGS_KEYWORDS = "colorKeywords"

const GROUP_FAVORITES = "i18n:group_favorites"
const GROUP_HISTORY = "i18n:group_history"

function safeJsonParse<T>(raw: string | undefined | null, fallback: T): T {
  if (!raw) return fallback
  try {
    return JSON.parse(raw) as T
  } catch {
    return fallback
  }
}

function normalizeColorHex(input: string): ColorHex | null {
  const raw = input.trim()
  const match = raw.match(/^#?([0-9a-fA-F]{6})$/)
  if (!match) return null
  return `#${match[1].toUpperCase()}` as ColorHex
}

function uniqUpperColors(colors: string[]): ColorHex[] {
  const seen = new Set<string>()
  const out: ColorHex[] = []
  for (const c of colors) {
    const normalized = normalizeColorHex(c)
    if (!normalized) continue
    if (seen.has(normalized)) continue
    seen.add(normalized)
    out.push(normalized)
  }
  return out
}

async function getColorHistory(ctx: Context): Promise<ColorHex[]> {
  const raw = (await api.GetSetting(ctx, SETTINGS_COLOR_HISTORY)) || "[]"
  const parsed = safeJsonParse<unknown>(raw, [])
  if (!Array.isArray(parsed)) return []
  return uniqUpperColors(parsed as string[])
}

async function saveColorHistory(ctx: Context, colors: ColorHex[]): Promise<void> {
  await api.SaveSetting(ctx, SETTINGS_COLOR_HISTORY, JSON.stringify(colors), false)
}

async function getFavoriteColors(ctx: Context): Promise<ColorHex[]> {
  const raw = (await api.GetSetting(ctx, SETTINGS_FAVORITES)) || "[]"
  const parsed = safeJsonParse<unknown>(raw, [])
  if (!Array.isArray(parsed)) return []
  return uniqUpperColors(parsed as string[])
}

async function saveFavoriteColors(ctx: Context, colors: ColorHex[]): Promise<void> {
  await api.SaveSetting(ctx, SETTINGS_FAVORITES, JSON.stringify(colors), false)
}

async function getColorKeywords(ctx: Context): Promise<KeywordMap> {
  const raw = (await api.GetSetting(ctx, SETTINGS_KEYWORDS)) || "{}"
  const parsed = safeJsonParse<unknown>(raw, {})
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {}

  const out: KeywordMap = {}
  for (const [key, value] of Object.entries(parsed as Record<string, unknown>)) {
    const normalized = normalizeColorHex(key)
    if (!normalized) continue
    if (!Array.isArray(value)) continue
    const keywords = (value as unknown[]).map(v => (typeof v === "string" ? v.trim() : "")).filter(v => v.length > 0)
    if (keywords.length > 0) out[normalized] = Array.from(new Set(keywords))
  }
  return out
}

async function saveColorKeywords(ctx: Context, keywords: KeywordMap): Promise<void> {
  await api.SaveSetting(ctx, SETTINGS_KEYWORDS, JSON.stringify(keywords), false)
}

function colorIcon(color: ColorHex): WoxImage {
  return {
    ImageType: "svg",
    ImageData: `<svg width="512" height="512" xmlns="http://www.w3.org/2000/svg"><rect width="512" height="512" fill="${color}" rx="32"/></svg>`
  }
}

async function ensureExecutable(binPath: string): Promise<void> {
  if (process.platform !== "darwin") return
  if (!fs.existsSync(binPath)) return
  try {
    await fs.promises.chmod(binPath, 0o755)
  } catch {
    // If chmod fails, spawn will likely fail with EACCES anyway; keep the original error surface.
  }
}

function matchesTerms(color: ColorHex, keywords: string[], terms: string[]): boolean {
  if (terms.length === 0) return true
  const colorLower = color.toLowerCase()
  const keywordLower = keywords.map(k => k.toLowerCase())
  return terms.every(t => colorLower.includes(t) || keywordLower.some(k => k.includes(t)))
}

function parseKeywordInput(raw: string): string[] {
  const parts = raw
    .split(",")
    .map(p => p.trim())
    .filter(p => p.length > 0)
  return Array.from(new Set(parts))
}

type TextBoxValue = {
  Key: string
  Label: string
  DefaultValue: string
  Tooltip: string
  MaxLines: number
  GetKey: () => string
  GetDefaultValue: () => string
  Translate: (translator: (ctx: Context, key: string) => string) => void
}

function textBox(params: { key: string; label: string; defaultValue: string; tooltip?: string; maxLines?: number }): PluginSettingDefinitionItem {
  const value: TextBoxValue = {
    Key: params.key,
    Label: params.label,
    DefaultValue: params.defaultValue,
    Tooltip: params.tooltip ?? "",
    MaxLines: params.maxLines ?? 1,
    GetKey: () => params.key,
    GetDefaultValue: () => params.defaultValue,
    Translate: () => {}
  }

  return {
    Type: "textbox",
    Value: value,
    DisabledInPlatforms: [],
    IsPlatformSpecific: false
  }
}

export const plugin: Plugin = {
  init: async (ctx: Context, initParams: PluginInitParams) => {
    api = initParams.API
    pluginDirectory = initParams.PluginDirectory
    await api.Log(ctx, "Info", "Init finished")
  },

  query: async (ctx: Context, query: Query): Promise<Result[]> => {
    await api.Log(ctx, "Info", `query start, query=${query.RawQuery}, command='${query.Command}'`)

    if (query.Command === "pick") {
      return [
        {
          Title: "i18n:result_pick_title",
          SubTitle: "i18n:result_pick_subtitle",
          Icon: { ImageType: "relative", ImageData: "images/app.png" },
          Actions: [
            {
              Type: "execute",
              Name: "i18n:action_pick_color",
              Icon: actionIcons.pick,
              IsDefault: true,
              Action: async () => {
                const binName = process.platform === "win32" ? "color_picker_windows.exe" : "color_picker_macos"
                const binPath = path.join(pluginDirectory, "bin", binName)

                await api.Log(ctx, "Info", `Starting color picker from: ${binPath}`)

                await ensureExecutable(binPath)

                const output = await new Promise<string>((resolve, reject) => {
                  const p = spawn(binPath, [])
                  let stdout = ""
                  let stderr = ""
                  p.stdout.on("data", d => (stdout += String(d)))
                  p.stderr.on("data", d => (stderr += String(d)))
                  p.on("error", reject)
                  p.on("close", code => {
                    if (code === 0) resolve(stdout.trim())
                    else reject(new Error(stderr || `color picker exited with ${code}`))
                  })
                })

                const normalized = normalizeColorHex(output)
                if (!normalized) {
                  await api.Log(ctx, "Warning", `Invalid or empty color from stdout: ${output}`)
                  return
                }

                const colors = await getColorHistory(ctx)
                const filteredColors = colors.filter(c => c !== normalized)
                filteredColors.unshift(normalized)
                const updatedColors = filteredColors.slice(0, 50)
                await saveColorHistory(ctx, updatedColors)

                await api.Copy(ctx, {
                  type: "text",
                  text: normalized
                })

                const notifyPickedPrefix = await api.GetTranslation(ctx, `notify_picked_prefix`)
                await api.Notify(ctx, `${notifyPickedPrefix}${normalized}`)
                await api.HideApp(ctx)
              }
            } satisfies ExecuteResultAction
          ]
        } satisfies Result
      ]
    }

    const [history, favorites, keywordMap] = await Promise.all([getColorHistory(ctx), getFavoriteColors(ctx), getColorKeywords(ctx)])

    const terms = query.Search.trim().toLowerCase().split(/\s+/).filter(Boolean)
    const favoriteSet = new Set(favorites)

    const buildColorResult = async (color: ColorHex, group: string, canDeleteFromHistory: boolean): Promise<Result> => {
      const keywords = keywordMap[color] || []
      const keywordText = keywords.join(", ")
      const isFavorite = favoriteSet.has(color)

      const copyAction: ResultAction = {
        Type: "execute",
        Name: "i18n:action_copy",
        Icon: actionIcons.copy,
        IsDefault: true,
        Action: async () => {
          await api.Copy(ctx, {
            type: "text",
            text: color
          })
        }
      }

      const favoriteAction: ResultAction = {
        Type: "execute",
        Name: isFavorite ? "i18n:action_unfavorite" : "i18n:action_favorite",
        Icon: isFavorite ? actionIcons.unstar : actionIcons.star,
        PreventHideAfterAction: true,
        Action: async () => {
          const currentFavorites = await getFavoriteColors(ctx)
          const nowSet = new Set(currentFavorites)
          const updated = nowSet.has(color) ? currentFavorites.filter(c => c !== color) : [color, ...currentFavorites.filter(c => c !== color)]
          await saveFavoriteColors(ctx, updated)
          await api.RefreshQuery(ctx, { PreserveSelectedIndex: true })
        }
      }

      const editKeywordsAction: ResultAction = {
        Type: "form",
        Name: "i18n:action_edit_keywords",
        Icon: actionIcons.resultAlias,
        PreventHideAfterAction: true,
        Form: [
          textBox({
            key: "keyword",
            label: "i18n:keyword_label",
            defaultValue: keywordText,
            tooltip: "i18n:keyword_tooltip",
            maxLines: 2
          })
        ],
        OnSubmit: async (first: Context | FormActionContext, second?: FormActionContext) => {
          const actionCtx = second ? (first as Context) : ctx
          const actionContext = second ?? (first as FormActionContext)
          const raw = String(actionContext.Values.keyword ?? "").trim()
          const keywords = parseKeywordInput(raw)
          // Form actions are submitted after the query result has been rendered, so the callback
          // must use the fresh action context from Wox. Reusing the query context made Ctrl+Enter
          // reach this handler without the submitted Values payload and the keyword edit was lost.
          // The optional second argument keeps this compatible with the current SDK type signature.
          const current = await getColorKeywords(actionCtx)
          if (keywords.length === 0) delete current[color]
          else current[color] = keywords
          await saveColorKeywords(actionCtx, current)
          await api.RefreshQuery(actionCtx, { PreserveSelectedIndex: true })
        }
      } satisfies FormResultAction

      const actions: ResultAction[] = [copyAction, favoriteAction, editKeywordsAction]

      if (canDeleteFromHistory) {
        actions.push({
          Type: "execute",
          Name: "i18n:action_remove_history",
          Icon: actionIcons.remove,
          PreventHideAfterAction: true,
          Action: async () => {
            const currentHistory = await getColorHistory(ctx)
            await saveColorHistory(
              ctx,
              currentHistory.filter(c => c !== color)
            )
            await api.RefreshQuery(ctx, { PreserveSelectedIndex: true })
          }
        })
      }

      const subtitleKeywordsPrefix = await api.GetTranslation(ctx, `subtitle_keywords_prefix`)

      return {
        Id: `color:${color}`,
        Title: color,
        SubTitle: keywords.length > 0 ? `${subtitleKeywordsPrefix}${keywordText}` : "i18n:subtitle_click_copy",
        Icon: colorIcon(color),
        Group: group,
        GroupScore: group === GROUP_FAVORITES ? 100 : 10,
        Actions: actions
      }
    }

    const favoriteResults = await Promise.all(favorites.filter(c => matchesTerms(c, keywordMap[c] || [], terms)).map(c => buildColorResult(c, GROUP_FAVORITES, history.includes(c))))

    const historyResults = await Promise.all(
      history
        .filter(c => !favoriteSet.has(c))
        .filter(c => matchesTerms(c, keywordMap[c] || [], terms))
        .map(c => buildColorResult(c, GROUP_HISTORY, true))
    )

    const allResults = [...favoriteResults, ...historyResults]

    if (allResults.length === 0) {
      const hasAny = favorites.length > 0 || history.length > 0
      return [
        {
          Title: hasAny ? "i18n:empty_no_match" : "i18n:empty_no_colors",
          SubTitle: "i18n:empty_pick_hint",
          Icon: { ImageType: "relative", ImageData: "images/app.png" },
          Actions: [
            {
              Type: "execute",
              Name: "i18n:action_pick_color",
              Icon: actionIcons.pick,
              IsDefault: true,
              Action: async () => {
                await api.ChangeQuery(ctx, { QueryType: "input", QueryText: "color pick" })
              }
            }
          ]
        }
      ]
    }

    return allResults
  }
}
