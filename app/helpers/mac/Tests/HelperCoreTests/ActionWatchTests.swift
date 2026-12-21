// A submit or a typed key must not read the character.
@testable import HelperCore
import XCTest

final class ActionWatchTests: XCTestCase {
    func testReturnOrEnterWithoutCommandControlOrOptionIsASubmit() {
        let submit = ActionWatch.KeyAction(kind: "submit", keys: "return")
        XCTAssertEqual(ActionWatch.keyAction(flags: [], keyCode: 36, character: { XCTFail("read the character"); return nil }), submit)
        XCTAssertEqual(ActionWatch.keyAction(flags: [], keyCode: 76, character: { XCTFail("read the character"); return nil }), submit)
        XCTAssertNil(ActionWatch.keyAction(flags: .maskShift, keyCode: 36, character: { XCTFail("read the character"); return nil }))
    }

    func testOtherKeysSendNothingAndReadNoCharacter() {
        let unread = { () -> String? in
            XCTFail("read the character")
            return nil
        }
        XCTAssertNil(ActionWatch.keyAction(flags: [], keyCode: 0, character: unread))
        XCTAssertNil(ActionWatch.keyAction(flags: .maskShift, keyCode: 0, character: unread))
        XCTAssertNil(ActionWatch.keyAction(flags: [.maskShift, .maskAlphaShift], keyCode: 49, character: unread))
        // Option types a character: @ on a German layout, é on a US one.
        XCTAssertNil(ActionWatch.keyAction(flags: .maskAlternate, keyCode: 37, character: unread))
        XCTAssertNil(ActionWatch.keyAction(flags: [.maskAlternate, .maskShift], keyCode: 14, character: unread))
    }
}
