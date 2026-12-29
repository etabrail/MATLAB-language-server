function paths = verifiedNeighbors(name, width)
    % Return other exact M-files in the same group of current-folder entries.
    % Copyright 2026 The MathWorks, Inc.
    entries = builtin('dir', '*.m');
    index = find(strcmp({entries.name}, [char(name) '.m']), 1);
    first = 1 + width * floor((index - 1) / width);
    folder = [pwd filesep];
    paths = {};
    for k = first:min(first + width - 1, numel(entries))
        if k == index
            continue;
        end
        file = entries(k).name;
        id = file(1:end-2);
        if isvarname(id) && strcmp(builtin('which', id), [folder id '.m'])
            paths{end+1} = [folder id '.m']; %#ok<AGROW>
        end
    end
end
