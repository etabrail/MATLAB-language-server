function results = parseFunctionGroups(paths, sources)
    % Share parser setup across ordinary function files with explicit boundaries.
    % Leave empty slots for the individual parser.
    % Copyright 2026 The MathWorks, Inc.

    results = cell(size(paths));
    sources = reshape(sources, size(paths));
    ordinary = startsWith(sources, "function ") & endsWith(sources, newline) & ...
        ~contains(sources, ["%%", "%{", "%}", "arguments", "classdef"]) & ...
        ~contains(paths, [filesep + "@", filesep + "+", filesep + "private" + filesep]);
    names = strings(size(paths));
    signature = '^function[ \t]+(?:(?:\w+|\[[^\n]*\])[ \t]*=[ \t]*)?([a-zA-Z]\w*)[ \t]*\(';
    for k = find(ordinary)
        text = char(sources(k));
        [~, name, ext] = fileparts(paths(k));
        token = regexp(text, signature, 'tokens', 'once');
        if ext == ".m" && ~isempty(token) && name == token{1} && ...
                count(sources(k), "function") == 1 && ~isempty(regexp(text, '\n[ \t]*end[ \t]*\n$', 'once'))
            names(k) = name;
        end
    end

    indices = find(names ~= "");
    groupSize = 32;
    for first = 1:groupSize:numel(indices)
        group = indices(first:min(first + groupSize - 1, numel(indices)));
        if numel(group) > 1 && numel(unique(names(group))) == numel(group)
            results(group) = parseGroup(paths(group), sources(group), names(group));
        end
    end
end

function results = parseGroup(paths, texts, names)
    results = cell(size(paths));
    offsets = [0 cumsum(count(texts, newline))];
    try
        data = matlabls.handlers.indexing.parseInfoFromDocument(char(join(texts, "")), char(paths(1)), 0);
    catch
        % Let individual parsing attribute a parser error to its own file.
        return
    end

    % Only split a single implicit section with one complete scope per file.
    if isfield(data, 'errorInfo') || data.hasClassInfo || ~isempty(data.classReferences) || ...
            numel(data.sections) ~= 1 || data.sections{1}.isExplicit || ...
            numel(data.globalScope.functionScopes) ~= numel(paths)
        return
    end
    scopes = data.globalScope.functionScopes;
    for j = 1:numel(paths)
        scope = scopes{j};
        if scope.range(1) ~= offsets(j) || scope.range(3) ~= offsets(j+1) - 1 || ...
                ~strcmp(scope.declarationNameId.name, names(j)) || ...
                ~isempty(scope.nestedScopes) || ~isempty(scope.argumentsBlocks)
            return
        end
    end

    blocks = data.conditionalBlocks;
    lines = cellfun(@(b) b.range(1), blocks);
    data.globalScope.functionScopes = {};
    data.conditionalBlocks = {};
    data.timeToIndex = data.timeToIndex / numel(paths);
    for j = 1:numel(paths)
        % Restore the physical file's public declaration and zero-based lines.
        delta = [offsets(j) 0 offsets(j) 0];
        one = data;
        one.sections{1}.range = [0 0 offsets(j+1) - offsets(j) 0];
        scope = scopes{j};
        scope.isPublic = true;
        scope.range = scope.range - delta;
        scope.declarationNameId.range = scope.declarationNameId.range - delta;
        scope.variableDefinitions = shiftIds(scope.variableDefinitions, delta);
        scope.variableReferences = shiftIds(scope.variableReferences, delta);
        scope.functionOrUnboundReferences = shiftIds(scope.functionOrUnboundReferences, delta);
        one.globalScope.functionScopes = {scope};
        selected = blocks(lines >= offsets(j) & lines < offsets(j+1));
        for k = 1:numel(selected)
            b = selected{k};
            b.range = b.range - delta;
            b.startKeywordRange = b.startKeywordRange - delta;
            b.endKeywordRange = b.endKeywordRange - delta;
            for m = 1:numel(b.middleKeywordRanges)
                b.middleKeywordRanges{m} = b.middleKeywordRanges{m} - delta;
            end
            one.conditionalBlocks{k} = b;
        end
        results{j} = struct('filePath', char(paths(j)), 'status', 'ok', 'codeData', one);
    end
end

function ids = shiftIds(ids, delta)
    for j = 1:numel(ids)
        id = ids{j};
        id.range = id.range - delta;
        for k = 1:numel(id.components)
            id.components{k}.range = id.components{k}.range - delta;
        end
        ids{j} = id;
    end
end
