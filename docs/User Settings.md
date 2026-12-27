# User Settings in SwarmUI

(TODO: general info about settings)

## Path Format

`User -> OutpathBuilder -> Format` accepts the following format keys:

- `[year]`: 4-digit year, eg 2023
- `[month]`: 2-digit month, eg 07
- `[month_name]`: full month name, eg July
- `[day]`: 2-digit day, eg 29
- `[day_name]`: full day name, eg Saturday
- `[hour]`: 2-digit hour, eg 12
- `[minute]`: 2-digit minute, eg 04
- `[second]`: 2-digit second, eg 30
- `[millisecond]`: 3-digit millisecond, eg 057
- `[request_time_inc]`: an arbitrary incrementing number of requests to force orderly names, pair as `[hour][minute][request_time_inc]` to get unique linear id prefixes.
- `[prompt]`: the prompt (often cut off by `MaxLenPerPart`)
- `[negative_prompt]`: the negative prompt (often cut off by `MaxLenPerPart`)
- `[prompthash]`: a short (8 character) SHA256 hash prefix of the prompt
- `[negativeprompthash]`: a short (8 character) SHA256 hash prefix of the negative prompt
- `[seed]`: the seed number parameter
- `[cfg_scale]`: the CFG Scale parameter
- `[width]`: the Width parameter
- `[height]`: the Height parameter
- `[steps]`: the Steps number parameter
- `[model]`: the filename of the model
- `[model_title]`: the metadata title of the model
- `[user_name]`: the name of the user
- `[batch_id]`: the index # of this image within the batch
- `[some parameter name here]`: the value of the parameter named. Must have exact parameter name. For example `[refinermodel]` will get you the name of the refiner model.
    - It is always the actual parameter name as displayed on the Generate tab, in metadata, and anywhere else.
    - Formatting is very open ended as it is with all usages of parameters, for example with the CFG Scale parameter you can do `[cfgscale]` or `[CFG Scale]` or `[cfg_scale]` or anything like that, it will all just work.

If names overlap, a numeric index will be appended to the end, eg if `123-a cat.jpg` is your output but it already exists, `123-a cat-1.jpg` will be used.

## Filename Prefix

`Output Naming` → `Filename Prefix` uses the active output path, including manual and preset overrides. Slashes create subfolders immediately before the filename. Backslashes also work. The prefix is lowercased. Automatic placement adds an underscore between the last segment and the filename unless the segment already ends in one. A trailing slash adds folders only.

| Active format | Prefix | Result |
| --- | --- | --- |
| `[model]/[year][month]` | `set/test/OC01` | `[model]/set/test/oc01_[year][month]` |
| `[model]/[year][month]` | `set/test/` | `[model]/set/test/[year][month]` |
| `[model]/take-[filenameprefix]-[number]` | `set/OC01` | `[model]/set/take-oc01-[number]` |

Use `[filenameprefix]` for explicit placement with the format's own separators. Its folder segments go before the path component that contains the tag. Each prefix segment is limited to 40 characters. The output path length setting also limits the prefix text before the automatic separator is added. Empty segments, traversal segments, square brackets, and invalid filename characters are removed. Interior dots such as the dot in `v1.0` survive.

The number of folders a format may create is capped by the role's `MaxOutPathDepth` setting (default 5). A format nesting deeper than that has its extra folders joined into one, rather than being rejected — the filename itself is never altered.

## Hiding Folders From Image History

`User -> HiddenHistoryFolders` takes a comma separated list of folder names to leave out of the Image History browser, eg `_comfy0,VNCCS`. Use it for scratch or tool-owned folders that clutter the tree.

Only folders sitting directly in your output directory are matched, and matching is case-insensitive. A hidden folder and everything under it disappears from the listing on both the Generate tab and `/simple`. Nothing is deleted or moved - clear the setting and the folders come back.

This also covers folders a backend registers into the history, such as the ComfyUI scratch folders (`_comfy0` and friends), which are grafted into the listing rather than found by the directory walk.

## Folder Order In Image History

The `Starred` folder is pinned to the top of the Image History folder list on both the Generate tab and `/simple`; everything else stays A-Z. Its subfolders stay grouped underneath it.

