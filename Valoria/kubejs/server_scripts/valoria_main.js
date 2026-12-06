// Realms of Valoria — Elemental Magic Schools
// MAIN SERVER SCRIPT: recipe gating, the Teacher's Baton, and staff/teacher commands.
// Requires: startup_scripts/valoria_items.js + valoria_lessons_data.js (Rune + Baton items) and
//           server_scripts/valoria_recipes_data.js (auto-generated recipe data), both loaded first.
//
// How teaching works now: a teacher picks ONE specific lesson to teach with
// /valoria lesson <name> (one spell or gear piece at a time, e.g. "today's class is freeze"),
// then right-clicks a student with their Baton to grant just that one thing. Sneak + right-click
// with the Baton instead promotes/graduates the student to the next rank (Novice -> Apprentice ->
// Master) — a student's rank is a ceiling on which tier of lesson they're allowed to receive, so
// a Novice can't be handed a Master-tier spell even if their teacher has it loaded, but a
// higher-ranked student can still go back and pick up a lower-tier lesson they missed.

const VALORIA_ELEMENTS = ['fire', 'water', 'air', 'earth'];
const VALORIA_TIERS = ['novice', 'apprentice', 'master'];
const VALORIA_TIER_RANK = { novice: 1, apprentice: 2, master: 3 };

function valoriaCap(s) {
    return s.charAt(0).toUpperCase() + s.slice(1);
}

// ---------------------------------------------------------------------------
// 1. RECIPE GATING
// Removes every vanilla glyph/essence/focus/armor recipe this system controls, and re-adds
// a Valoria variant that requires that ONE lesson's unique Rune as an extra ingredient.
// ---------------------------------------------------------------------------
ServerEvents.recipes(event => {
    if (!global.VALORIA_GATED_RECIPES) {
        console.error('[Valoria] VALORIA_GATED_RECIPES is missing — check that valoria_recipes_data.js is present and loaded.');
        return;
    }

    const alreadyRemoved = {};
    global.VALORIA_GATED_RECIPES.forEach(entry => {
        if (!alreadyRemoved[entry.origId]) {
            event.remove({ id: entry.origId });
            alreadyRemoved[entry.origId] = true;
        }
    });

    global.VALORIA_GATED_RECIPES.forEach(entry => {
        event.custom(entry.json).id(entry.newId);
    });

    console.log(`[Valoria] Gated ${Object.keys(alreadyRemoved).length} base recipes into ${global.VALORIA_GATED_RECIPES.length} school-locked lesson variants.`);
});

// Finds the recipe-data entry for one specific lesson key, scoped to one element/school.
// (lessonKey alone isn't unique across elements — e.g. every school has its own "hat" lesson —
// so callers always know which element they're asking about, either the teacher's own school
// or the student's active school.)
function valoriaFindLesson(el, lessonKey) {
    if (!global.VALORIA_GATED_RECIPES) return null;
    for (let i = 0; i < global.VALORIA_GATED_RECIPES.length; i++) {
        const entry = global.VALORIA_GATED_RECIPES[i];
        if (entry.element === el && entry.lessonKey === lessonKey) return entry;
    }
    return null;
}

// ---------------------------------------------------------------------------
// 2. PERSISTENT PLAYER DATA (flat keys on player.persistentData, survives death/relog)
//   valoria_active_school     -> "fire" | "water" | "air" | "earth" | "" (set by staff, /valoria school set)
//   valoria_teacher_of        -> element this player is registered to teach, or "" (set by staff, /valoria teacher set)
//   valoria_progress_<el>     -> 0-3 int per element: the student's CURRENT RANK CEILING in that
//                                element (0 = not enrolled, 1 = Novice, 2 = Apprentice, 3 = Master).
//                                A teacher can grant any lesson at or below this rank; going higher
//                                requires the teacher to promote the student first (sneak + right
//                                click with the Baton). Never reset by switching schools, so a
//                                player keeps their rank and everything they've learned even after
//                                moving to a different school.
//   valoria_learned_<rune>    -> boolean per specific lesson rune: has this player already been
//                                granted this exact spell/gear piece (so a teacher can't double-grant it).
//   valoria_loaded_lesson     -> (on the TEACHER, not the student) the lessonKey they last set with
//                                /valoria lesson <name> — what a plain Baton right-click will grant next.
// ---------------------------------------------------------------------------

function valoriaGetProgress(player, el) {
    const key = 'valoria_progress_' + el;
    return player.persistentData.contains(key) ? player.persistentData.getInt(key) : 0;
}

function valoriaSetProgress(player, el, value) {
    player.persistentData.putInt('valoria_progress_' + el, value);
}

function valoriaGetActiveSchool(player) {
    return player.persistentData.getString('valoria_active_school');
}

function valoriaSetActiveSchool(player, el) {
    player.persistentData.putString('valoria_active_school', el);
}

function valoriaGetTeacherOf(player) {
    return player.persistentData.getString('valoria_teacher_of');
}

function valoriaHasLearned(player, rune) {
    return player.persistentData.getBoolean('valoria_learned_' + rune.split(':')[1]);
}

function valoriaSetLearned(player, rune) {
    player.persistentData.putBoolean('valoria_learned_' + rune.split(':')[1], true);
}

function valoriaGetLoadedLesson(teacher) {
    return teacher.persistentData.getString('valoria_loaded_lesson');
}

function valoriaSetLoadedLesson(teacher, lessonKey) {
    teacher.persistentData.putString('valoria_loaded_lesson', lessonKey);
}

// ---------------------------------------------------------------------------
// 3. TEACHER'S BATON
//   Right-click a student  -> grant them the lesson you currently have loaded (see /valoria lesson).
//   Sneak + right-click    -> promote/graduate that student to the next rank in your school.
// ---------------------------------------------------------------------------
const VALORIA_BATON_IDS = VALORIA_ELEMENTS.map(el => `valoria:baton_${el}`);

ItemEvents.entityInteracted(VALORIA_BATON_IDS, event => {
    const heldId = event.item.id;
    const el = heldId.substring('valoria:baton_'.length);
    if (VALORIA_ELEMENTS.indexOf(el) === -1) return;

    const teacher = event.player;
    const target = event.target;
    if (!target.isPlayer()) return;

    const teacherOf = valoriaGetTeacherOf(teacher);
    if (teacherOf !== el) {
        teacher.tell(`§cYou are not registered as the ${valoriaCap(el)} school's teacher. An admin needs to run: /valoria teacher set ${teacher.username} ${el}`);
        return;
    }

    const sneaking = teacher.isShiftKeyDown();
    let activeSchool = valoriaGetActiveSchool(target);

    if (activeSchool && activeSchool !== el) {
        teacher.tell(`§c${target.username} is currently enrolled in the ${valoriaCap(activeSchool)} school, not ${valoriaCap(el)}. Switching schools has to go through staff first.`);
        return;
    }

    if (!activeSchool) {
        // Brand new student — showing up to your class is what enrolls them, straight in at Novice
        // rank. No admin/website step needed for a first enrollment.
        valoriaSetActiveSchool(target, el);
        valoriaSetProgress(target, el, 1);
        teacher.tell(`§a${target.username} has enrolled in the ${valoriaCap(el)} school at Novice rank!`);
        target.tell(`§6You've joined the ${valoriaCap(el)} school at Novice rank!`);
        if (sneaking) return; // enrolling already put them at Novice — nothing further to promote to yet
    }

    if (sneaking) {
        // PROMOTE / GRADUATE — independent of any specific lesson.
        const rank = valoriaGetProgress(target, el);
        if (rank >= VALORIA_TIERS.length) {
            teacher.tell(`§e${target.username} is already at Master rank, nothing higher to promote to.`);
            return;
        }
        const newRank = rank + 1;
        valoriaSetProgress(target, el, newRank);
        teacher.tell(`§aPromoted ${target.username} to ${valoriaCap(VALORIA_TIERS[newRank - 1])} rank in ${valoriaCap(el)}.`);
        target.tell(`§6Your ${valoriaCap(el)} teacher has promoted you to ${valoriaCap(VALORIA_TIERS[newRank - 1])} rank! You can now be taught ${valoriaCap(VALORIA_TIERS[newRank - 1])}-tier lessons.`);
        return;
    }

    // GRANT — hand over whatever lesson the teacher currently has loaded.
    const loadedKey = valoriaGetLoadedLesson(teacher);
    if (!loadedKey) {
        teacher.tell('§cYou haven\'t loaded a lesson yet. Run /valoria lesson <name> first, then right-click your student.');
        return;
    }

    const lessonEntry = valoriaFindLesson(el, loadedKey);
    if (!lessonEntry) {
        teacher.tell(`§cThe lesson you loaded isn't part of the ${valoriaCap(el)} curriculum. Run /valoria lesson again to pick a valid one.`);
        return;
    }

    const studentRank = valoriaGetProgress(target, el);
    const neededRank = VALORIA_TIER_RANK[lessonEntry.tier];
    if (studentRank < neededRank) {
        const rankName = studentRank > 0 ? valoriaCap(VALORIA_TIERS[studentRank - 1]) : 'unranked';
        teacher.tell(`§c${target.username} is only ${rankName}, but ${lessonEntry.displayName} needs ${valoriaCap(lessonEntry.tier)} rank. Sneak + right-click to promote them first.`);
        return;
    }

    if (valoriaHasLearned(target, lessonEntry.rune)) {
        teacher.tell(`§e${target.username} has already been granted ${lessonEntry.displayName}.`);
        return;
    }

    target.give(Item.of(lessonEntry.rune, 1));
    valoriaSetLearned(target, lessonEntry.rune);
    teacher.tell(`§aGranted ${target.username} the rune for ${lessonEntry.displayName}.`);
    target.tell(`§6Your ${valoriaCap(el)} teacher taught you ${lessonEntry.displayName}! Take your rune to the Scribe's Table (or the matching crafting station, for gear) to finish learning it.`);
});

// ---------------------------------------------------------------------------
// 4. COMMANDS
//   Admin-only (op level 2):
//     /valoria school set <player> <fire|water|air|earth>   -- also how staff switch someone
//     /valoria school get <player>
//     /valoria teacher set <player> <fire|water|air|earth>
//     /valoria teacher clear <player>
//     /valoria progress get <player>
//   Teacher-facing (any player, checked at runtime against valoria_teacher_of, NOT node-gated):
//     /valoria lesson <lessonKey>   -- load the lesson your next plain Baton right-click will grant
// ---------------------------------------------------------------------------
ServerEvents.commandRegistry(event => {
    const { commands: Commands, arguments: Arguments } = event;

    // Attaches one literal branch per element onto `node`, each calling fn(ctx, element).
    function withElementBranches(node, fn) {
        VALORIA_ELEMENTS.forEach(el => {
            node.then(Commands.literal(el).executes(ctx => {
                fn(ctx, el);
                return 1;
            }));
        });
        return node;
    }

    function say(ctx, msg) {
        ctx.source.sendSuccess(() => Text.of(msg), false);
    }

    const adminGate = src => src.hasPermission(2);
    const root = Commands.literal('valoria');

    // --- school set / get --- (admin only; this is also how a switch happens: run 'set' again with the new element)
    const schoolSet = withElementBranches(
        Commands.argument('player', Arguments.PLAYER.create(event)),
        (ctx, el) => {
            const target = Arguments.PLAYER.getResult(ctx, 'player');
            target.persistentData.putString('valoria_active_school', el);
            say(ctx, `Set ${target.username}'s active school to ${valoriaCap(el)}. Their existing progress in any school is untouched.`);
        }
    );

    const schoolGet = Commands.argument('player', Arguments.PLAYER.create(event)).executes(ctx => {
        const target = Arguments.PLAYER.getResult(ctx, 'player');
        const active = valoriaGetActiveSchool(target) || '(none)';
        say(ctx, `${target.username}'s active school: ${active}`);
        return 1;
    });

    root.then(Commands.literal('school').requires(adminGate)
        .then(Commands.literal('set').then(schoolSet))
        .then(Commands.literal('get').then(schoolGet))
    );

    // --- teacher set / clear --- (admin only)
    const teacherSet = withElementBranches(
        Commands.argument('player', Arguments.PLAYER.create(event)),
        (ctx, el) => {
            const target = Arguments.PLAYER.getResult(ctx, 'player');
            target.persistentData.putString('valoria_teacher_of', el);
            say(ctx, `${target.username} is now registered as the ${valoriaCap(el)} school's teacher. Give them the matching Baton.`);
        }
    );

    const teacherClear = Commands.argument('player', Arguments.PLAYER.create(event)).executes(ctx => {
        const target = Arguments.PLAYER.getResult(ctx, 'player');
        target.persistentData.putString('valoria_teacher_of', '');
        say(ctx, `${target.username} is no longer registered as a teacher.`);
        return 1;
    });

    root.then(Commands.literal('teacher').requires(adminGate)
        .then(Commands.literal('set').then(teacherSet))
        .then(Commands.literal('clear').then(teacherClear))
    );

    // --- progress get --- (admin only)
    const progressGet = Commands.argument('player', Arguments.PLAYER.create(event)).executes(ctx => {
        const target = Arguments.PLAYER.getResult(ctx, 'player');
        const parts = VALORIA_ELEMENTS.map(el => `${valoriaCap(el)}: ${VALORIA_TIERS[valoriaGetProgress(target, el) - 1] || 'not enrolled'}`);
        say(ctx, `${target.username}'s progress — ${parts.join(', ')}`);
        return 1;
    });

    root.then(Commands.literal('progress').requires(adminGate).then(Commands.literal('get').then(progressGet)));

    // --- lesson <key> --- (teacher-facing: no permission-level gate on this node, since ordinary
    // registered teachers, not just ops, need to run it. Validity is checked at runtime instead —
    // both "are you a registered teacher at all" and "is this lesson actually part of your school".)
    const lessonRoot = Commands.literal('lesson');
    const lessonKeys = new Set();
    (global.VALORIA_GATED_RECIPES || []).forEach(entry => lessonKeys.add(entry.lessonKey));

    lessonKeys.forEach(key => {
        lessonRoot.then(Commands.literal(key).executes(ctx => {
            const sender = ctx.source.player;
            if (!sender) {
                ctx.source.sendFailure(Text.of('Only players can use this command.'));
                return 0;
            }
            const teacherOf = valoriaGetTeacherOf(sender);
            if (!teacherOf) {
                sender.tell('§cYou are not registered as a teacher for any school.');
                return 0;
            }
            const entry = valoriaFindLesson(teacherOf, key);
            if (!entry) {
                sender.tell(`§c"${key}" isn't part of the ${valoriaCap(teacherOf)} curriculum.`);
                return 0;
            }
            valoriaSetLoadedLesson(sender, key);
            sender.tell(`§aLoaded today's lesson: ${entry.displayName} §7(${valoriaCap(entry.tier)} tier). Right-click a student with your Baton to grant it.`);
            return 1;
        }));
    });

    root.then(lessonRoot);

    event.register(root);
});
