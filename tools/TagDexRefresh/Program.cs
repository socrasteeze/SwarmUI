using SwarmUI.Builtin_TagDexExtension;
using System;
using System.IO;
using System.Threading;

if (args.Length != 2 || !File.Exists(args[0]))
{
    Console.Error.WriteLine("Usage: TagDexRefresh <existing.csv> <output.csv>");
    return 2;
}
try
{
    (int kept, int male, int unclear) = await TagDexRefresh.DownloadAsync(args[0], args[1], TagDexRefresh.DefaultCache, null, (done, total) =>
    {
        if (total == 0 || done % 100 == 0 || done == total)
        {
            Console.WriteLine(total == 0 ? $"Scanned {done} tags" : $"Processed {done} of {total} candidates");
        }
    }, CancellationToken.None);
    Console.WriteLine($"Kept {kept}, dropped male {male}, dropped unclear {unclear}.");
    return 0;
}
catch (Exception ex)
{
    Console.Error.WriteLine($"Refresh failed ({ex.GetType().Name}). No CSV published.");
    return 1;
}
