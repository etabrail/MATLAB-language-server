function matchedCsv = checkBuiltinNames(namesCsv)
    % CHECKBUILTINNAMES Accepts a comma-separated list of bare MATLAB identifiers and
    % returns a comma-separated list of those confirmed as MATLAB built-ins
    % (`exist(name, 'builtin') == 5`).

    % Copyright 2026 The MathWorks, Inc.

    raw = strtrim(char(string(namesCsv)));
    if isempty(raw)
        matchedCsv = '';
        return;
    end
    parts = strsplit(raw, ',');
    matched = {};
    for k = 1:numel(parts)
        nm = strtrim(parts{k});
        if ~isempty(nm) && exist(nm, 'builtin') == 5
            matched{end + 1} = nm; %#ok<AGROW>
        end
    end
    matchedCsv = strjoin(matched, ',');
end
