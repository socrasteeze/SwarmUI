using Newtonsoft.Json.Linq;
using SwarmUI.Accounts;
using SwarmUI.Core;
using SwarmUI.WebAPI;

namespace SwarmUI.Builtin_TagDexExtension;

public partial class TagDexExtension
{
    /// <summary>Returns the operator's lists and picker status. Stars use their existing routes.</summary>
    [API.APIDescription("Gets the local operator's named character lists and eligibility counts.", "\"schema\": 1, \"complete\": true, \"lists\": []")]
    public Task<JObject> TagDexGetCharacterLists(Session session)
    {
        if (!TagDexCharacterLists.IsOperator(session))
        {
            return Task.FromResult(DescribeCharacterLists(null, false, false));
        }
        (TagDexCharacterLists.Snapshot view, bool stale) = TagDexCharacterLists.State(session.User, !Program.IsSpokeMode);
        return Task.FromResult(DescribeCharacterLists(view, !Program.IsSpokeMode && !Program.NoPersist && session.User.MayCreateSessions && view is not null, stale));
    }

    /// <summary>Creates an empty list with a client-supplied immutable ID.</summary>
    [API.APIDescription("Creates an empty character list. Send id, slug, label and revision.", "\"schema\": 1, \"complete\": true, \"lists\": [...]")]
    public Task<JObject> TagDexCreateCharacterList(Session session, [API.APIParameter("Flat character-list create payload.")] JObject data)
        => EditCharacterLists(session, data, TagDexCharacterLists.Edit.Create);

    /// <summary>Renames and/or relabels an existing list.</summary>
    [API.APIDescription("Updates list metadata. Send id, slug, label and revision.", "\"schema\": 1, \"complete\": true, \"lists\": [...]")]
    public Task<JObject> TagDexUpdateCharacterList(Session session, [API.APIParameter("Flat character-list update payload.")] JObject data)
        => EditCharacterLists(session, data, TagDexCharacterLists.Edit.Update);

    /// <summary>Sets membership explicitly. There is no toggle or star side effect.</summary>
    [API.APIDescription("Sets list membership. Send id, name, Boolean present and revision.", "\"schema\": 1, \"complete\": true, \"lists\": [...]")]
    public Task<JObject> TagDexSetCharacterListMember(Session session, [API.APIParameter("Flat membership payload.")] JObject data)
        => EditCharacterLists(session, data, TagDexCharacterLists.Edit.Member);

    /// <summary>Applies one edit and returns the committed snapshot on success.</summary>
    private static Task<JObject> EditCharacterLists(Session session, JObject data, TagDexCharacterLists.Edit edit)
    {
        (TagDexCharacterLists.Snapshot view, JObject error) = TagDexCharacterLists.Mutate(session, data, edit);
        return Task.FromResult(error ?? DescribeCharacterLists(view, true, false));
    }

    /// <summary>Provides eligibility and unavailable membership without changing the stored snapshot.</summary>
    private static JObject DescribeCharacterLists(TagDexCharacterLists.Snapshot view, bool canEdit, bool stale)
    {
        JObject response = TagDexCharacterLists.Wire(view);
        response["canEdit"] = canEdit;
        response["stale"] = stale;
        if (view is null || view.Lists.IsEmpty)
        {
            return response;
        }
        TagDexList source = TagDexData.EnsureLoaded(TagDexCharacterLists.Source);
        JArray lists = (JArray)response["lists"];
        for (int i = 0; i < lists.Count; i++)
        {
            JArray unavailable = [];
            JArray ineligible = [];
            int eligible = 0;
            foreach (string name in view.Lists[i].Members)
            {
                if (source is null || !source.ByName.TryGetValue(name, out int index))
                {
                    unavailable.Add(name);
                }
                else if (!TagDexPromptTags.IsEligible(source.Entries[index], TagDexKind.Character))
                {
                    ineligible.Add(name);
                }
                else
                {
                    eligible++;
                }
            }
            lists[i]["eligibleCount"] = eligible;
            lists[i]["unavailable"] = unavailable;
            lists[i]["ineligible"] = ineligible;
        }
        return response;
    }
}
