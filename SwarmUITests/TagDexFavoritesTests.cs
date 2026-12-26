using NUnit.Framework;
using SwarmUI.Builtin_TagDexExtension;

namespace SwarmUITests;

/// <summary>Tests outbound TagDex favorite sync.</summary>
[TestFixture]
public class TagDexFavoritesTests
{
    /// <summary>Only local favorite additions can reach AnimaDex.</summary>
    [TestCase(false, false, false)]
    [TestCase(false, true, false)]
    [TestCase(true, false, false)]
    [TestCase(true, true, true)]
    public void ShouldPushFavoriteOnlyForLocalAdditions(bool syncBack, bool favorited, bool expected)
    {
        Assert.That(TagDexFavorites.ShouldPushFavorite(syncBack, favorited), Is.EqualTo(expected));
    }
}
