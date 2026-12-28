function times = benchmarkWorkspaceParsing (varargin)
    % Measure disk, prepared-source and direct document parsing in milliseconds.
    % Pass additional file parser handles to compare variants on the same inputs.
    % Copyright 2026 The MathWorks, Inc.

    folder = tempname;
    mkdir(folder);
    cleanup = onCleanup(@() rmdir(folder, 's'));
    paths = fullfile(folder, "calc" + (0:99) + ".m");
    texts = cell(size(paths));
    for k = 1:numel(paths)
        texts{k} = sprintf('function y = calc%d(x)\n    v = x .* x;\n    y = sum(v) + %d;\nend\n', k-1, k-1);
        fid = fopen(paths(k), 'wb');
        fwrite(fid, strrep(texts{k}, newline, sprintf('\r\n')), 'uint8');
        fclose(fid);
    end

    parsers = [varargin, {@matlabls.handlers.indexing.parseInfoFromFiles}];
    sources = string(texts);
    count = numel(parsers) + 2;
    times = zeros(12, count);
    t = tic;
    reference = parsers{1}(paths, 0);
    fprintf('First file batch in ms %.3f\n', 1000 * toc(t));
    assert(all(cellfun(@(entry) strcmp(entry.status, 'ok'), reference)));
    reference = omitTimings(reference);

    % Rotate the first parser. Discard the first round.
    documents = cell(size(paths));
    for round = 0:size(times, 1)
        for j = mod((0:count-1) + round, count) + 1
            t = tic;
            if j == count
                for k = 1:numel(paths)
                    documents{k} = matlabls.handlers.indexing.parseInfoFromDocument(texts{k}, char(paths(k)), 0);
                end
            elseif j == count - 1
                entries = matlabls.handlers.indexing.parseInfoFromFiles(paths, 0, sources);
            else
                entries = parsers{j}(paths, 0);
            end
            elapsed = 1000 * toc(t);
            if round > 0
                times(round, j) = elapsed;
            end

            if j == count
                for k = 1:numel(paths)
                    assert(isequaln(rmfield(documents{k}, 'timeToIndex'), reference{k}.codeData));
                end
            elseif j == count - 1
                entries = omitTimings(entries);
                for k = 1:numel(paths)
                    assert(strcmp(entries{k}.filePath, reference{k}.filePath));
                    assert(isequaln(entries{k}.codeData, reference{k}.codeData));
                end
            else
                assert(isequaln(omitTimings(entries), reference));
            end
        end
    end
    disp([cellfun(@func2str, parsers, 'UniformOutput', false), {'preparedSources', 'parseInfoFromDocument'}]);
    disp(median(times));
end

function entries = omitTimings (entries)
    for k = 1:numel(entries)
        entries{k}.codeData = rmfield(entries{k}.codeData, 'timeToIndex');
    end
end
