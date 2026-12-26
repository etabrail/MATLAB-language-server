function result = getExternalClassMetadata (className)
    % GETEXTERNALCLASSMETADATA Returns structured metadata for an external/built-in
    % MATLAB class via matlab.metadata.Class.fromName (or meta.class.fromName),
    % including transitive superclasses, Abstract/Sealed/RestrictsSubclassing flags,
    % and declared/inherited abstract and overridable members.

    % Copyright 2026 The MathWorks, Inc.

    nameChar = char(string(className));
    if isempty(nameChar)
        result = makeNotFound(nameChar);
        return;
    end

    try
        mc = lookupMetaClass(nameChar);
        if isempty(mc)
            result = makeNotFound(nameChar);
            return;
        end

        directSupers = cell(1, numel(mc.SuperclassList));
        for k = 1:numel(mc.SuperclassList)
            directSupers{k} = char(mc.SuperclassList(k).Name);
        end

        transitiveSupers = collectTransitiveSuperclasses(mc);

        methodList = mc.MethodList;
        methodsOut = cell(1, numel(methodList));
        abstractMethods = {};
        for k = 1:numel(methodList)
            m = methodList(k);
            mName = char(m.Name);
            defName = '';
            if ~isempty(m.DefiningClass)
                defName = char(m.DefiningClass.Name);
            end
            [accessKind, allowedClasses] = classifyMetaAccess(m.Access);
            isAbs = logical(m.Abstract);
            if isAbs
                abstractMethods{end + 1} = mName; %#ok<AGROW>
            end
            methodsOut{k} = struct( ...
                'name', mName, ...
                'definingClass', defName, ...
                'isAbstract', isAbs, ...
                'isSealed', logical(m.Sealed), ...
                'isStatic', logical(m.Static), ...
                'accessKind', accessKind, ...
                'allowedClasses', {allowedClasses} ...
            );
        end

        propList = mc.PropertyList;
        propsOut = cell(1, numel(propList));
        abstractProps = {};
        for k = 1:numel(propList)
            p = propList(k);
            pName = char(p.Name);
            defName = '';
            if ~isempty(p.DefiningClass)
                defName = char(p.DefiningClass.Name);
            end
            [getAccessKind, getAllowed] = classifyMetaAccess(p.GetAccess);
            [setAccessKind, setAllowed] = classifyMetaAccess(p.SetAccess);
            isAbs = logical(p.Abstract);
            if isAbs
                abstractProps{end + 1} = pName; %#ok<AGROW>
            end
            propsOut{k} = struct( ...
                'name', pName, ...
                'definingClass', defName, ...
                'isAbstract', isAbs, ...
                'isConstant', logical(p.Constant), ...
                'getAccessKind', getAccessKind, ...
                'getAllowedClasses', {getAllowed}, ...
                'setAccessKind', setAccessKind, ...
                'setAllowedClasses', {setAllowed} ...
            );
        end

        eventsOut = {};
        if isprop(mc, 'EventList')
            eventList = mc.EventList;
            eventsOut = cell(1, numel(eventList));
            for k = 1:numel(eventList)
                eventsOut{k} = char(eventList(k).Name);
            end
        end

        enumsOut = {};
        if isprop(mc, 'EnumerationMemberList')
            enumList = mc.EnumerationMemberList;
            enumsOut = cell(1, numel(enumList));
            for k = 1:numel(enumList)
                enumsOut{k} = char(enumList(k).Name);
            end
        end

        restrictsSub = false;
        if isprop(mc, 'RestrictsSubclassing')
            restrictsSub = logical(mc.RestrictsSubclassing);
        end

        result = struct( ...
            'status', 'ok', ...
            'name', char(mc.Name), ...
            'isAbstract', logical(mc.Abstract), ...
            'isSealed', logical(mc.Sealed), ...
            'restrictsSubclassing', restrictsSub, ...
            'directSuperclasses', {directSupers}, ...
            'transitiveSuperclasses', {transitiveSupers}, ...
            'abstractMethods', {unique(abstractMethods, 'stable')}, ...
            'abstractProperties', {unique(abstractProps, 'stable')}, ...
            'methods', {methodsOut}, ...
            'properties', {propsOut}, ...
            'events', {unique(eventsOut, 'stable')}, ...
            'enumerations', {unique(enumsOut, 'stable')} ...
        );
    catch ME
        result = struct( ...
            'status', 'error', ...
            'name', nameChar, ...
            'errorInfo', char(ME.message) ...
        );
    end
end

function mc = lookupMetaClass (nameChar)
    if exist('matlab.metadata.Class', 'class') == 8
        mc = matlab.metadata.Class.fromName(nameChar);
    else
        mc = meta.class.fromName(nameChar);
    end
end

function result = makeNotFound (nameChar)
    result = struct( ...
        'status', 'not_found', ...
        'name', nameChar ...
    );
end

function transitive = collectTransitiveSuperclasses (rootMc)
    visited = containers.Map('KeyType', 'char', 'ValueType', 'logical');
    visited(char(rootMc.Name)) = true;
    queue = {};
    for k = 1:numel(rootMc.SuperclassList)
        queue{end + 1} = rootMc.SuperclassList(k); %#ok<AGROW>
    end

    transitive = {};
    head = 1;
    while head <= numel(queue)
        cur = queue{head};
        head = head + 1;
        curName = char(cur.Name);
        if isKey(visited, curName)
            continue;
        end
        visited(curName) = true;
        transitive{end + 1} = curName; %#ok<AGROW>
        for k = 1:numel(cur.SuperclassList)
            queue{end + 1} = cur.SuperclassList(k); %#ok<AGROW>
        end
    end
end

function [accessKind, allowedClasses] = classifyMetaAccess (rawAccess)
    allowedClasses = {};
    if ischar(rawAccess) || (isstring(rawAccess) && isscalar(rawAccess))
        tok = lower(char(rawAccess));
        if any(strcmp(tok, {'public', 'protected', 'private'}))
            accessKind = tok;
            return;
        end
        accessKind = 'unknown';
        return;
    end

    if iscell(rawAccess)
        if isempty(rawAccess)
            accessKind = 'private';
            return;
        end
        names = {};
        for k = 1:numel(rawAccess)
            item = rawAccess{k};
            if isa(item, 'meta.class') || isa(item, 'matlab.metadata.Class')
                names{end + 1} = char(item.Name); %#ok<AGROW>
            else
                accessKind = 'unknown';
                allowedClasses = {};
                return;
            end
        end
        accessKind = 'access_list';
        allowedClasses = unique(names, 'stable');
        return;
    end

    if isa(rawAccess, 'meta.class') || isa(rawAccess, 'matlab.metadata.Class')
        if isempty(rawAccess)
            accessKind = 'private';
            return;
        end
        names = cell(1, numel(rawAccess));
        for k = 1:numel(rawAccess)
            names{k} = char(rawAccess(k).Name);
        end
        accessKind = 'access_list';
        allowedClasses = unique(names, 'stable');
        return;
    end

    accessKind = 'unknown';
end
